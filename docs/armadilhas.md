# Armadilhas

*[Arquitetura](arquitetura.md) · [Segurança](seguranca.md) · [Recursos](recursos.md) · [Armadilhas](armadilhas.md) · [Testes](testes.md) · [← README](../README.md)*

Três comportamentos de biblioteca que não estão na documentação, custaram tempo e mudaram o código. São a parte deste projeto que eu não teria aprendido lendo sobre SSH.

A primeira é a pior: ela desliga a verificação de host **sem erro nenhum**.

---

## O `hostVerifier` do `ssh2` aceita qualquer host se você retornar algo

O `ssh2` chama o verificador assim:

```js
const ret = hostVerifier(key, verify);
if (ret !== undefined) verify(ret);
```

Ou seja: se a função **retornar** qualquer valor diferente de `undefined`, o
`ssh2` resolve a verificação imediatamente com esse valor. Escrever o callback
como arrow de expressão devolveria a `Promise` pendente, o `ssh2` chamaria
`verify(Promise)`, e como uma Promise não é `false`, o host seria **aceito sem
verificação alguma**. A falha seria silenciosa: nenhum erro, apenas a checagem
deixando de existir. Por isso o callback usa corpo em bloco e não retorna nada.

---

---

## Dois detalhes do `xterm.js` que moldaram o código

**O objeto `theme` é substituído, não mesclado.** Enviar um tema parcial apaga
as cores que ficaram de fora, então `sanitize()` sempre completa as 21 chaves a
partir da paleta base antes de entregar.

**Mudar a fonte não redimensiona sozinho.** Alterar tamanho, altura de linha ou
espaçamento muda quantas colunas e linhas cabem, mas o `fit()` precisa ser
chamado — e o PTY remoto precisa ser avisado com `resize()`, ou programas de
tela cheia continuam desenhando nas dimensões antigas. É a mesma lição do
redimensionamento de janela, por outro caminho.

A pré-visualização é criada na primeira vez que a aba é aberta, e o terminal
principal só refaz o `fit` ao voltar para a aba dele: o `xterm.js` mede errado
dentro de um container oculto.

---

---

## A `WriteStream` do `ssh2` nunca emite `finish`

Uma transferência só pode ser dada como concluída quando o **destino** fecha de
verdade. O caminho óbvio — esperar `finish` ou checar `writableFinished` — não
funciona aqui: a `WriteStream` do `ssh2` nasce com `emitClose: false` e chama
`destroy()` dentro de `_final`, **antes** do callback, o que suprime o evento
`finish` por completo. Em `close`, `writableFinished` é sempre `false`, e um fim
normal fica indistinguível de um cancelamento.

Em compensação, ela só emite `close` quando o servidor confirmou o fechamento
do arquivo remoto; se falhar, vem `error`. Daí o critério adotado: a origem
terminou (`end`), o destino fechou limpo (`close`) e nenhum cancelamento foi
pedido — e quem confere se o conteúdo chegou inteiro é o chamador, comparando
bytes com o tamanho esperado. Era exatamente este ponto que fazia todo envio
terminar como "transferência interrompida" apesar de o arquivo chegar correto.
