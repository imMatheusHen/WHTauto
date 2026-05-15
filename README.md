# WhatsApp Current Chat Trigger

Userscript para Tampermonkey no WhatsApp Web.

Ele observa somente a conversa aberta no momento e, quando um nome ou numero permitido envia uma mensagem que bate com os gatilhos configurados, responde com apenas uma das respostas aleatorias.

O script tem um botao flutuante `WA ON` ou `WA OFF` para abrir e fechar o painel a qualquer momento. O painel agora comeca recolhido para pesar menos na abertura do WhatsApp.

## Arquivo principal

- `whatsapp-group-trigger.user.js`

## Como instalar

1. Instale o Tampermonkey no Chrome.
2. Abra o painel do Tampermonkey.
3. Crie um novo script.
4. Apague o conteudo padrao.
5. Cole o conteudo de `whatsapp-group-trigger.user.js`.
6. Salve.
7. Abra `https://web.whatsapp.com/`.

## Como usar

1. Entre no grupo ou conversa desejada.
2. Abra o popup `WA Trigger` no canto superior direito.
3. No painel:
   - se quiser ignorar filtro de nomes, ligue `Qualquer contato`
   - clique em `Ler contatos do chat`
   - marque os contatos detectados que podem disparar a resposta
   - se quiser, adicione numeros ou nomes manualmente no campo de contatos
   - adicione gatilhos com `+ Gatilho`
   - adicione respostas com `+ Resposta`
4. Ajuste as protecoes:
   - `Cooldown geral (s)`: trava global entre respostas
   - `Cooldown contato (s)`: evita responder o mesmo contato muitas vezes seguidas
   - `Bloquear repetida por (s)`: segura triggers iguais em pouco tempo
   - `Max respostas por vez`: limita quantas respostas podem sair numa janela curta
   - `Janela de limite (s)`: tamanho dessa janela
   - `Atraso min (s)` e `Atraso max (s)`: atraso aleatorio antes de responder
5. Use tambem:
   - `Nao sobrescrever texto digitado`: nao responde se ja houver texto no campo
   - `Uma resposta pendente por vez`: impede varios envios simultaneos
6. As alteracoes sao salvas automaticamente.
7. Ligue `Ativar automacao`.
8. Use `Resetar` se quiser limpar tudo: contatos marcados, contatos detectados e cache interno dos chats.
9. Use `Enviar teste` para mandar uma mensagem de prova no chat aberto usando a primeira resposta configurada.

## Comportamento

- Vale para o chat aberto no momento.
- Ao trocar de conversa, o script passa a observar o novo chat.
- A opcao `Qualquer contato` vale por conversa e ignora a lista de nomes marcados naquele chat.
- Os contatos marcados agora ficam separados por conversa, para nao misturar nomes de chats diferentes.
- Mensagens antigas do chat nao sao respondidas automaticamente ao abrir ou trocar de conversa.
- O script guarda uma base do momento em que voce entrou no chat para evitar que mensagens antigas reaparecidas pelo DOM sejam disparadas de novo.
- Mensagens de sistema sao ignoradas.
- O painel mostra contatos detectados no chat para facilitar marcar quem pode disparar resposta.
- O botao `Resetar` limpa a memoria interna completa do script, inclusive contatos detectados e contatos marcados.
- Gatilhos e respostas usam uma lista visual com botoes `+` e `-`.
- Quando um trigger bate, apenas uma resposta aleatoria e escolhida por vez.
- Existe protecao contra flood por cooldown global, cooldown por remetente, duplicidade e limite por janela.

## Observacao

- O WhatsApp Web muda o DOM com certa frequencia. Se o campo de envio ou a leitura das mensagens parar de funcionar, os seletores do script podem precisar de ajuste.
- O painel foi validado carregando no WhatsApp Web logado em 15 de maio de 2026.
- O envio real foi validado no grupo `teste`, incluindo a API interna de teste e o botao `Enviar teste`.
