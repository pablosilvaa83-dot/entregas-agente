# Agente Alimentar de Resumo de Entregas

Serviço contínuo para acompanhar mensagens de um grupo do WhatsApp e enviar resumo por texto ao responsável todos os dias às 22h, horário de São Paulo.

## Variáveis Railway

- `TZ=America/Sao_Paulo`
- `DATA_DIR=/data`
- `OPENAI_MODEL=gpt-6-luna`
- `OPENAI_API_KEY`: chave da API OpenAI, configurada como variável secreta no Railway

## Inicialização

1. Monte um volume persistente em `/data`.
2. Inicie o serviço e escaneie o QR dos logs no WhatsApp do número dedicado, em Aparelhos conectados.
3. Inclua o número do agente no grupo de entregas.
4. No privado do agente, envie `/vincular`.
5. Envie `/grupos` e `/grupo N` para escolher o grupo correto.
6. Use `/status` para confirmar a configuração.

A primeira pessoa a usar `/vincular` torna-se responsável. Faça isso logo após o pareamento e mantenha o número do agente restrito.

## Operação

Registra mensagens, texto/caption e horário em armazenamento persistente. Imagens são descritas por IA e áudios são transcritos quando a chave está configurada. Às 22h, envia o resumo do dia para o responsável. Comandos: `/vincular`, `/grupos`, `/grupo N`, `/status`, `/ajuda`.

A conexão usa automação do WhatsApp Web e pode ser desconectada ou bloqueada. A sessão fica no volume para persistir entre reinicializações.
