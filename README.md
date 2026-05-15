# WhatsApp Current Chat Trigger

Userscript para Tampermonkey no WhatsApp Web.

Ele observa somente a conversa aberta no momento e, quando um nome ou numero permitido envia uma mensagem que bate com os gatilhos configurados, responde com apenas uma das respostas aleatorias.

O script tem um balao flutuante `WA` ou `ON` para abrir e fechar o painel a qualquer momento. Ele pode ser arrastado pela bolinha ou pelo topo do painel, e a posicao fica salva.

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
2. Abra o balao `WA Trigger` no canto esquerdo.
3. No painel:
   - se quiser ignorar filtro de nomes, ligue `Qualquer contato`
   - se quiser filtrar por remetente, clique em `Ler contatos` e marque/adiciona nomes no campo `Contatos permitidos`
   - escreva um gatilho por linha em `Gatilhos`
   - escreva uma resposta por linha em `Respostas`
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
8. Use `Reset memoria` se quiser limpar mensagens vistas, cooldowns e contatos detectados.
9. Use `Enviar teste` para mandar uma mensagem de prova no chat aberto usando a primeira resposta configurada.

## Comportamento

- Vale para o chat aberto no momento.
- Ao trocar de conversa, o script passa a observar o novo chat.
- A opcao `Qualquer contato` ignora a lista de nomes permitidos.
- Mensagens antigas do chat nao sao respondidas automaticamente ao abrir ou trocar de conversa.
- Ao ativar a automacao, o script marca as mensagens atuais como ja vistas para evitar resposta retroativa.
- Em respostas do WhatsApp, o texto da mensagem citada e ignorado para evitar gatilho falso.
- Mensagens de sistema sao ignoradas.
- O painel mostra contatos detectados no chat para facilitar marcar quem pode disparar resposta.
- Gatilhos e respostas usam campos simples de texto, um item por linha.
- Quando um trigger bate, apenas uma resposta aleatoria e escolhida por vez.
- Existe protecao contra flood por cooldown global, cooldown por remetente, duplicidade e limite por janela.

## Observacao

- O WhatsApp Web muda o DOM com certa frequencia. Se o campo de envio ou a leitura das mensagens parar de funcionar, os seletores do script podem precisar de ajuste.
- O painel foi validado carregando no WhatsApp Web logado em 15 de maio de 2026.
- O envio real foi validado no grupo `teste`, incluindo a API interna de teste e o botao `Enviar teste`.
- O disparo automatico ainda precisa de uma mensagem recebida nova para validacao final.
