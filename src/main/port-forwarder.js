/**
 * PortForwarder - Túneis locais (equivalente ao `ssh -L`).
 *
 * Cada túnel é um servidor TCP nesta máquina. Para cada conexão que ele aceita,
 * um canal `direct-tcpip` (RFC 4254, seção 7.2) é aberto na sessão SSH já
 * autenticada, e os dois lados são ligados. O destino é resolvido pelo
 * SERVIDOR SSH: `127.0.0.1` como destino é o próprio servidor, não esta máquina.
 *
 * Todas as conexões de todos os túneis viajam multiplexadas na mesma conexão
 * SSH — nenhum login novo é feito.
 */
const net = require('net');
const EventEmitter = require('events');

// Endereço de escuta FIXO. Não é parâmetro, não vem do Renderer e não é
// configurável pela interface: um túnel escutando em 0.0.0.0 deixaria qualquer
// máquina da rede local usar a sessão SSH do usuário sem credencial nenhuma.
const BIND_ADDRESS = '127.0.0.1';

// Abaixo de 1024 são portas privilegiadas no Linux e no macOS (exigem root), e
// costumam já estar ocupadas por serviços do sistema.
const MIN_LOCAL_PORT = 1024;
const MAX_PORT = 65535;
const MAX_TUNNELS = 16;

// Hostname, IPv4 ou IPv6 sem colchetes. Qualquer outra coisa (espaço, barra,
// caractere de controle) é recusada antes de chegar ao protocolo.
const HOST_PATTERN = /^[A-Za-z0-9.\-:]+$/;
const MAX_HOST_LENGTH = 253;

// Intervalo mínimo entre atualizações de contadores enviadas à interface.
// Uma transferência grande gera milhares de eventos `data` por segundo.
const UPDATE_THROTTLE_MS = 500;

// Códigos de falha de abertura de canal (RFC 4254, seção 5.1).
const OPEN_FAILURE = {
  ADMINISTRATIVELY_PROHIBITED: 1,
  CONNECT_FAILED: 2,
  UNKNOWN_CHANNEL_TYPE: 3,
  RESOURCE_SHORTAGE: 4,
};

/** Aceita número ou string só de dígitos; devolve inteiro ou NaN. */
function toPort(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : NaN;
  }
  if (typeof value === 'string' && /^\d{1,5}$/.test(value.trim())) {
    return parseInt(value.trim(), 10);
  }
  return NaN;
}

/**
 * Valida e normaliza uma regra vinda do Renderer.
 *
 * Só três campos são lidos. Qualquer outro campo enviado — inclusive um
 * endereço de escuta — é ignorado, porque o objeto de saída é montado do zero.
 *
 * @param {{localPort:any, remoteHost:any, remotePort:any}} input
 * @returns {{localPort:number, remoteHost:string, remotePort:number}}
 * @throws {Error} com mensagem pronta para exibir ao usuário
 */
function validateRule(input) {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Regra de túnel inválida.');
  }

  const localPort = toPort(input.localPort);
  if (!(localPort >= MIN_LOCAL_PORT && localPort <= MAX_PORT)) {
    throw new Error(`Porta local deve ser um número entre ${MIN_LOCAL_PORT} e ${MAX_PORT}.`);
  }

  const remotePort = toPort(input.remotePort);
  if (!(remotePort >= 1 && remotePort <= MAX_PORT)) {
    throw new Error(`Porta de destino deve ser um número entre 1 e ${MAX_PORT}.`);
  }

  const remoteHost = typeof input.remoteHost === 'string' ? input.remoteHost.trim() : '';
  if (!remoteHost) {
    throw new Error('Informe o host de destino (ex.: 127.0.0.1 para o próprio servidor).');
  }
  if (remoteHost.length > MAX_HOST_LENGTH || !HOST_PATTERN.test(remoteHost)) {
    throw new Error('Host de destino inválido. Use um hostname, IPv4 ou IPv6.');
  }

  return { localPort, remoteHost, remotePort };
}

/** Traduz a falha de abertura do canal em algo que o usuário consiga resolver. */
function describeOpenFailure(err, rule) {
  const target = `${rule.remoteHost}:${rule.remotePort}`;

  switch (err && err.reason) {
    case OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED:
      return 'O servidor SSH recusou o túnel: port forwarding está desabilitado ' +
        '(AllowTcpForwarding no sshd_config) ou bloqueado para este usuário.';
    case OPEN_FAILURE.CONNECT_FAILED:
      return `O servidor SSH não conseguiu conectar em ${target}. ` +
        'O serviço está parado, a porta está errada ou um firewall bloqueia o acesso a partir do servidor.';
    case OPEN_FAILURE.RESOURCE_SHORTAGE:
      return 'O servidor SSH recusou abrir mais um canal (limite de sessões/canais atingido).';
    default:
      return `Falha ao abrir o canal para ${target}: ${err ? err.message : 'erro desconhecido'}`;
  }
}

/** Traduz falhas do listen local. */
function describeListenError(err, localPort) {
  if (err.code === 'EADDRINUSE') {
    return `A porta ${localPort} já está em uso nesta máquina. ` +
      'Escolha outra (ex.: 5433 se já existe um PostgreSQL local na 5432).';
  }
  if (err.code === 'EACCES') {
    return `Sem permissão para escutar na porta ${localPort}. Use uma porta acima de ${MIN_LOCAL_PORT}.`;
  }
  return `Não foi possível abrir a porta ${localPort}: ${err.message}`;
}

class PortForwarder extends EventEmitter {
  constructor() {
    super();
    /** Cliente ssh2 autenticado. Só existe enquanto a sessão está ativa. */
    this.client = null;
    /** @type {Map<number, object>} */
    this.tunnels = new Map();
    this.nextId = 1;
  }

  /** Passa a usar uma sessão SSH já autenticada (chamado no evento `ready`). */
  attach(client) {
    this.client = client;
  }

  /**
   * Encerra todos os túneis e esquece o cliente.
   *
   * Recebe o cliente que está sendo encerrado para ignorar avisos atrasados:
   * o `close` de uma conexão antiga pode chegar depois de uma conexão nova ter
   * começado, e não pode derrubar os túneis da nova.
   */
  detach(client) {
    if (client && client !== this.client) {
      return;
    }
    this.client = null;
    this.stopAll();
  }

  /**
   * Abre um túnel. Resolve quando a porta local já está escutando.
   * @returns {Promise<object>} informações públicas do túnel
   */
  async start(input) {
    if (!this.client) {
      throw new Error('Conecte-se a um servidor antes de abrir um túnel.');
    }

    const rule = validateRule(input);

    if (this.tunnels.size >= MAX_TUNNELS) {
      throw new Error(`Limite de ${MAX_TUNNELS} túneis simultâneos atingido.`);
    }
    for (const t of this.tunnels.values()) {
      if (t.rule.localPort === rule.localPort) {
        throw new Error(`Já existe um túnel na porta local ${rule.localPort}.`);
      }
    }

    const tunnel = {
      id: this.nextId++,
      rule,
      server: null,
      sockets: new Set(),
      totalConnections: 0,
      bytesIn: 0,
      bytesOut: 0,
      lastError: null,
      updateTimer: null,
    };

    // pauseOnConnect: ver _handleConnection.
    // allowHalfOpen: quando o cliente local termina de ENVIAR (half-close),
    // o socket precisa continuar aberto para RECEBER a resposta. Sem isso o
    // Node fecha os dois sentidos assim que chega o FIN, e a resposta do
    // destino se perde — clientes que fazem half-close veriam resposta vazia.
    const server = net.createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
      this._handleConnection(tunnel, socket);
    });
    tunnel.server = server;

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(new Error(describeListenError(err, rule.localPort)));
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      // exclusive: no Windows, impede que outro processo divida a porta.
      server.listen({ host: BIND_ADDRESS, port: rule.localPort, exclusive: true });
    });

    // A sessão pode ter caído enquanto o listen acontecia.
    if (!this.client) {
      server.close();
      throw new Error('A sessão SSH foi encerrada antes de o túnel abrir.');
    }

    // Erros do listener depois de aberto não devem derrubar o processo.
    server.on('error', (err) => {
      tunnel.lastError = err.message;
      this._emitUpdate(tunnel);
    });

    this.tunnels.set(tunnel.id, tunnel);
    const info = this._info(tunnel);
    this.emit('tunnel-opened', info);
    return info;
  }

  /** Fecha um túnel e todas as conexões que passam por ele. */
  stop(id) {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) {
      return false;
    }

    this.tunnels.delete(id);
    clearTimeout(tunnel.updateTimer);

    // close() só para de aceitar conexões novas; as abertas são destruídas
    // explicitamente, ou a porta continuaria ocupada até elas terminarem.
    tunnel.server.close();
    for (const socket of tunnel.sockets) {
      socket.destroy();
    }
    tunnel.sockets.clear();

    this.emit('tunnel-closed', { id });
    return true;
  }

  stopAll() {
    for (const id of [...this.tunnels.keys()]) {
      this.stop(id);
    }
  }

  list() {
    return [...this.tunnels.values()].map((t) => this._info(t));
  }

  /**
   * Liga uma conexão local a um canal novo da sessão SSH.
   *
   * Abrir o canal leva uma ida e volta ao servidor SSH. Nesse intervalo o
   * cliente local já pode estar enviando dados (o PostgreSQL, por exemplo,
   * manda a mensagem de startup assim que conecta). Nada se perde: o stream
   * só começa a fluir no pipe(). O pauseOnConnect vai além e nem lê do socket
   * até lá, deixando os dados no buffer do sistema operacional — o TCP aplica
   * o controle de fluxo em vez de o processo acumular memória.
   */
  _handleConnection(tunnel, socket) {
    if (!this.client || !this.tunnels.has(tunnel.id)) {
      socket.destroy();
      return;
    }

    const { rule } = tunnel;
    tunnel.sockets.add(socket);
    tunnel.totalConnections++;
    this._emitUpdate(tunnel, true);

    let channel = null;

    // Erros do lado local (cliente fechou abruptamente, ECONNRESET) são
    // normais; a limpeza acontece no 'close'.
    socket.on('error', () => {});

    socket.on('close', () => {
      tunnel.sockets.delete(socket);
      if (channel) {
        channel.destroy();
      }
      this._emitUpdate(tunnel, true);
    });

    // Os dois primeiros argumentos são a origem informada ao servidor SSH,
    // que o sshd registra em log. Não influenciam o roteamento.
    this.client.forwardOut(
      socket.remoteAddress || BIND_ADDRESS,
      socket.remotePort || 0,
      rule.remoteHost,
      rule.remotePort,
      (err, ch) => {
        if (err) {
          tunnel.lastError = describeOpenFailure(err, rule);
          this.emit('tunnel-error', { id: tunnel.id, message: tunnel.lastError });
          socket.destroy();
          return;
        }

        // O cliente local desistiu enquanto o canal abria.
        if (socket.destroyed || !this.tunnels.has(tunnel.id)) {
          ch.destroy();
          return;
        }

        channel = ch;
        tunnel.lastError = null;

        // Contadores, do ponto de vista desta máquina:
        // bytesOut = enviado ao destino, bytesIn = recebido dele.
        socket.on('data', (chunk) => {
          tunnel.bytesOut += chunk.length;
          this._emitUpdate(tunnel);
        });
        channel.on('data', (chunk) => {
          tunnel.bytesIn += chunk.length;
          this._emitUpdate(tunnel);
        });

        // pipe() nos dois sentidos cuida de backpressure: se um lado é lento,
        // o outro é pausado em vez de acumular dados na memória. Também
        // propaga o fim de envio (half-close) de cada lado.
        socket.pipe(channel);
        channel.pipe(socket);

        channel.on('error', () => socket.destroy());
        channel.on('close', () => socket.destroy());
      }
    );
  }

  /**
   * Emite o estado do túnel para a interface. Mudanças de conexão saem na hora;
   * contadores de bytes, no máximo a cada UPDATE_THROTTLE_MS.
   */
  _emitUpdate(tunnel, immediate = false) {
    if (!this.tunnels.has(tunnel.id)) {
      return;
    }

    if (immediate) {
      clearTimeout(tunnel.updateTimer);
      tunnel.updateTimer = null;
      this.emit('tunnel-update', this._info(tunnel));
      return;
    }

    if (tunnel.updateTimer) {
      return;
    }
    tunnel.updateTimer = setTimeout(() => {
      tunnel.updateTimer = null;
      if (this.tunnels.has(tunnel.id)) {
        this.emit('tunnel-update', this._info(tunnel));
      }
    }, UPDATE_THROTTLE_MS);
  }

  /** O que a interface pode ver. Nunca inclui conteúdo trafegado. */
  _info(tunnel) {
    return {
      id: tunnel.id,
      bindAddress: BIND_ADDRESS,
      localPort: tunnel.rule.localPort,
      remoteHost: tunnel.rule.remoteHost,
      remotePort: tunnel.rule.remotePort,
      activeConnections: tunnel.sockets.size,
      totalConnections: tunnel.totalConnections,
      bytesIn: tunnel.bytesIn,
      bytesOut: tunnel.bytesOut,
      lastError: tunnel.lastError,
    };
  }
}

module.exports = {
  PortForwarder,
  validateRule,
  describeOpenFailure,
  BIND_ADDRESS,
  MIN_LOCAL_PORT,
  MAX_TUNNELS,
  OPEN_FAILURE,
};
