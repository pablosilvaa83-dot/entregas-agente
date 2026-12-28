const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const QRCode = require('qrcode');
const cron = require('node-cron');
const { Client, LocalAuth } = require('whatsapp-web.js');
const OpenAI = require('openai');

const DATA_DIR = process.env.DATA_DIR || '/data';
const TZ = process.env.TZ || 'America/Sao_Paulo';
const MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';
fs.mkdirSync(DATA_DIR, { recursive: true });
const authDataPath = path.join(DATA_DIR, 'whatsapp-auth-new-number');
const chromeProfile = path.join(authDataPath, 'session');
for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) fs.rmSync(path.join(chromeProfile, name), { force: true });
const stateFile = path.join(DATA_DIR, 'settings.json');
const doneFile = path.join(DATA_DIR, 'last-summary.txt');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
let currentQr = null;
const pairingToken = process.env.PAIRING_VIEW_TOKEN || '';
const pairingServer = http.createServer(async (req, res) => {
  const expected = '/pair/' + pairingToken;
  if (!pairingToken || req.url !== expected) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end('Não encontrado'); }
  if (!currentQr) { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end('O WhatsApp já foi conectado ou está gerando um novo QR. Atualize esta página em alguns segundos.'); }
  try {
    const png = await QRCode.toBuffer(currentQr, { width: 720, margin: 3, errorCorrectionLevel: 'M' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
    res.end(png);
  } catch (e) { res.writeHead(500); res.end('Não foi possível gerar o QR'); }
});
pairingServer.listen(3000, '0.0.0.0', () => console.log('Página temporária de pareamento habilitada na porta 3000.'));

function dateKey(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function dayFile(date = dateKey()) {
  const dir = path.join(DATA_DIR, 'messages');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, date + '.jsonl');
}
function localTime(d) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(d);
}
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: authDataPath }),
  puppeteer: { headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined, args: ['--headless=new', '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }
});

client.on('qr', qr => {
  currentQr = qr;
  console.log('WhatsApp precisa de pareamento. O QR está disponível na página protegida de pareamento.');
});
client.on('authenticated', () => {
  console.log('WhatsApp autenticado');
  setTimeout(async () => {
    try { console.log('Estado do WhatsApp após autenticação:', await client.getState()); }
    catch (e) { console.error('Falha ao consultar estado do WhatsApp', e.message); }
  }, 30000);
});
client.on('loading_screen', (percent, message) => console.log('WhatsApp Web carregando:', percent, message));
client.on('change_state', state => console.log('Estado do WhatsApp:', state));
client.on('auth_failure', e => console.error('Falha de autenticação', e));
client.on('disconnected', reason => {
  console.error('WhatsApp desconectado', reason);
  setTimeout(() => client.initialize().catch(e => console.error('Falha ao reconectar', e)), 10000);
});
client.on('ready', async () => {
  console.log('WhatsApp conectado. Identificador:', client.info.wid._serialized);
  const groups = (await client.getChats()).filter(c => c.isGroup);
  console.log('Grupos encontrados:', JSON.stringify(groups.map(g => ({ name: g.name, id: g.id._serialized }))));
  if (state.owner && state.groupId) console.log('Agente configurado. Resumo diário às 22h (' + TZ + ').');
  else console.log('Configuração pendente. No privado do agente, use /vincular, /grupos e /grupo N.');
});

async function privateReply(msg, text) {
  await client.sendMessage(msg.from, text);
}
client.on('message', async msg => {
  try {
    if (msg.fromMe) return;
    const chat = await msg.getChat();
    if (!chat.isGroup) {
      if (msg.body.trim() === '/vincular') {
        console.log('Comando /vincular recebido no privado.');
        if (state.owner && state.owner !== msg.from) {
          return privateReply(msg, 'Este agente já está vinculado a outro responsável. Fale com o administrador para trocar o vínculo.');
        }
        if (!state.owner) {
          state.owner = msg.from;
          saveState();
        }
        await privateReply(msg, 'Número vinculado para receber os resumos. Agora envie /grupos para escolher o grupo.');
        return;
      }
      if (!state.owner || msg.from !== state.owner) {
        await privateReply(msg, 'Este agente ainda não está vinculado ao responsável. O responsável deve enviar /vincular primeiro.');
        return;
      }
      if (msg.body.trim() === '/grupos') {
        const groups = (await client.getChats()).filter(c => c.isGroup);
        const list = groups.map((g, i) => (i + 1) + '. ' + g.name).join('\n');
        await privateReply(msg, list ? 'Grupos disponíveis:\n' + list + '\n\nEscolha com /grupo N.' : 'Não encontrei grupos. Adicione o número do agente ao grupo e tente novamente.');
        return;
      }
      const selected = msg.body.trim().match(/^\/grupo\s+(\d+)$/);
      if (selected) {
        const groups = (await client.getChats()).filter(c => c.isGroup);
        const group = groups[Number(selected[1]) - 1];
        if (!group) return privateReply(msg, 'Número de grupo inválido. Envie /grupos para ver a lista atual.');
        state.groupId = group.id._serialized;
        state.groupName = group.name;
        saveState();
        return privateReply(msg, 'Grupo selecionado: ' + group.name + '. Vou acompanhar as mensagens e enviar o resumo escrito às 22h.');
      }
      if (msg.body.trim() === '/status') {
        return privateReply(msg, 'Status: ' + (state.groupId ? 'grupo ' + state.groupName : 'falta escolher grupo') + '; resumo diário às 22h, horário de São Paulo; IA ' + (openai ? 'configurada' : 'aguardando OPENAI_API_KEY') + '.');
      }
      if (msg.body.trim() === '/ajuda') {
        return privateReply(msg, 'Comandos: /vincular, /grupos, /grupo N, /status. O fechamento é enviado diariamente às 22h.');
      }
      return;
    }
    if (!state.groupId || chat.id._serialized !== state.groupId) return;
    const timestamp = new Date((msg.timestamp || Math.floor(Date.now() / 1000)) * 1000);
    const record = {
      at: timestamp.toISOString(),
      time: localTime(timestamp),
      sender: (await msg.getContact()).pushname || 'Participante',
      text: (msg.body || '').trim(),
      type: msg.type,
      media: Boolean(msg.hasMedia)
    };
    if (msg.hasMedia && openai) {
      try {
        const media = await msg.downloadMedia();
        if (media && media.data) {
          const bytes = Buffer.from(media.data, 'base64');
          if (media.mimetype.startsWith('image/')) {
            const answer = await openai.responses.create({
              model: MODEL, store: false,
              instructions: 'Descreva somente informação útil para identificar ocorrências de entrega visíveis na imagem. Não invente. Responda em português, em até 3 frases.',
              input: [{ role: 'user', content: [
                { type: 'input_text', text: record.text || 'Analise a imagem anexada à mensagem do grupo de entregas.' },
                { type: 'input_image', image_url: 'data:' + media.mimetype + ';base64,' + bytes.toString('base64'), detail: 'low' }
              ] }]
            });
            record.mediaNote = answer.output_text;
          } else if (media.mimetype.startsWith('audio/')) {
            const ext = media.mimetype.includes('ogg') ? 'ogg' : media.mimetype.includes('mp4') ? 'm4a' : media.mimetype.includes('mpeg') ? 'mp3' : 'webm';
            const audio = await OpenAI.toFile(bytes, 'mensagem.' + ext, { type: media.mimetype });
            const tr = await openai.audio.transcriptions.create({ model: 'gpt-4o-mini-transcribe', file: audio, language: 'pt' });
            record.mediaNote = 'Transcrição do áudio: ' + tr.text;
          } else {
            record.mediaNote = 'Anexo recebido (' + media.mimetype + ').';
          }
        }
      } catch (e) {
        record.mediaNote = 'Anexo recebido, mas não foi possível analisar.';
        console.error('Falha ao analisar anexo', e.message);
      }
    } else if (msg.hasMedia) {
      record.mediaNote = 'Anexo recebido; análise visual/áudio aguardando chave da API.';
    }
    fs.appendFileSync(dayFile(dateKey(timestamp)), JSON.stringify(record) + '\n');
  } catch (e) {
    console.error('Falha ao processar mensagem', e.message);
  }
});

async function sendDailySummary() {
  const today = dateKey();
  if (!state.owner || !state.groupId) {
    console.log('Resumo não enviado: agente ainda não vinculado a um responsável e grupo.');
    return;
  }
  if (fs.existsSync(doneFile) && fs.readFileSync(doneFile, 'utf8').trim() === today) return;
  const file = dayFile(today);
  const entries = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
  if (!entries.length) {
    await client.sendMessage(state.owner, 'Fechamento de entregas • ' + today + '\nNenhuma mensagem foi registrada hoje no grupo ' + state.groupName + '.');
    fs.writeFileSync(doneFile, today);
    return;
  }
  if (!openai) {
    await client.sendMessage(state.owner, 'Fechamento de entregas • ' + today + '\nRecebi ' + entries.length + ' mensagens no grupo ' + state.groupName + ', mas a análise de IA ainda não está ligada. Configure OPENAI_API_KEY no Railway para receber o resumo classificado.');
    return;
  }
  const transcript = entries.map(m => '[' + m.time + '] ' + m.sender + ': ' + (m.text || '(sem texto)') + (m.mediaNote ? ' [Anexo: ' + m.mediaNote + ']' : m.media ? ' [anexo sem transcrição]' : '')).join('\n');
  const answer = await openai.responses.create({
    model: MODEL, store: false,
    instructions: 'Você é um analista de ocorrências de entregas. Resuma as mensagens do grupo em português brasileiro para o responsável da operação. Considere atrasos, endereço incorreto, cliente ausente, falta ou troca de produto, avaria, devolução, problemas de veículo, comprovantes e entregas concluídas. Separe ocorrências confirmadas, pendências e itens que precisam de acompanhamento. Não invente dados nem trate conversa sem evidência como ocorrência. Cite horário e pessoa apenas quando ajudar a localizar. Seja claro e conciso. Se não houver problema, diga isso.',
    input: 'Data local: ' + today + '\nGrupo: ' + state.groupName + '\nMensagens do dia:\n' + transcript
  });
  await client.sendMessage(state.owner, 'RESUMO DE ENTREGAS • ' + today + '\n' + answer.output_text);
  fs.writeFileSync(doneFile, today);
  console.log('Resumo enviado às 22h para o responsável. Mensagens analisadas:', entries.length);
}
cron.schedule('0 22 * * *', () => sendDailySummary().catch(e => console.error('Falha no resumo diário', e.message)), { timezone: TZ });
console.log('Agente iniciado. Fechamento diário configurado para 22:00 em ' + TZ + '.');
client.initialize().catch(e => { console.error('Falha ao iniciar WhatsApp', e); process.exit(1); });
