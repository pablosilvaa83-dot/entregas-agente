const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const QRCode = require('qrcode');
const cron = require('node-cron');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const crypto = require('node:crypto');
const { identifyProduct, createStockCard } = require('./stock');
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
const stockReviewDir = path.join(DATA_DIR, 'stock-review');
fs.mkdirSync(stockReviewDir, { recursive: true });
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
if (!state.deliveryGroupId && state.groupId) state.deliveryGroupId = state.groupId;
if (!state.deliveryGroupName && state.groupName) state.deliveryGroupName = state.groupName;
const getDeliveryGroupId = () => state.deliveryGroupId || state.groupId || null;
const getDeliveryGroupName = () => state.deliveryGroupName || state.groupName || 'grupo de entregas';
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

const pendingReminders = new Map();

function clearRemindersForResponse(senderId) {
  for (const [key, pending] of pendingReminders) {
    if (key !== senderId) {
      clearTimeout(pending.timer);
      pendingReminders.delete(key);
      console.log('Alerta de 6 minutos cancelado após mensagem de outro participante.');
    }
  }
}

function isTruckSender(label) {
  const value = String(label || '');
  const hasPlate = /\b[A-Z]{3}[- ]?(?:[0-9][A-Z0-9][0-9]{2}|[0-9]{4})\b/i.test(value);
  return hasPlate || /caminh|carreta|truck|motorista|toco|van/i.test(value);
}

function fallbackOccurrenceCheck(record) {
  const value = [record.text, record.mediaNote].filter(Boolean).join(' ').toLowerCase();
  return /(ocorr[eê]ncia|problema|ajuda|socorro|atras|faltou|falta|avaria|danific|devolu|recus|cliente.{0,24}(ausente|n[aã]o)|n[aã]o recebeu|n[aã]o entreg|endere[cç]o|troca|quebrou|quebrada|preciso de (apoio|ajuda)|aguardando retorno|sem retorno)/i.test(value);
}

async function isOccurrenceOrHelp(record) {
  const text = [record.text, record.mediaNote].filter(Boolean).join('\n').trim();
  if (!text) return false;
  if (!openai) return fallbackOccurrenceCheck(record);
  try {
    const result = await openai.responses.create({
      model: MODEL,
      store: false,
      instructions: 'Responda apenas SIM ou NAO. Marque SIM somente se esta mensagem de motorista relatar uma ocorrência de entrega ou pedir ajuda/retorno de uma pessoa. Mensagens neutras, confirmações de entrega concluída e conversas sem pedido de ação devem ser NAO.',
      input: 'Caminhão: ' + record.truck + '\nMensagem: ' + text
    });
    return /^\s*sim\b/i.test((result.output_text || '').trim());
  } catch (e) {
    console.error('Falha ao classificar mensagem para alerta', e.message);
    return fallbackOccurrenceCheck(record);
  }
}

function startSixMinuteReminder(record) {
  if (!record.senderId || !record.groupId || !isTruckSender(record.truck) || pendingReminders.has(record.senderId)) return;
  const pending = { ...record, timer: null };
  pending.timer = setTimeout(async () => {
    if (pendingReminders.get(record.senderId) !== pending) return;
    try {
      let contact = null;
      try { contact = await client.getContactById(record.senderId); } catch {}
      const mentionId = contact?.id?.user || (record.senderId.includes('@') ? record.senderId.split('@')[0] : '');
      const mention = mentionId ? '@' + mentionId : record.truck;
      const excerpt = (record.text || record.mediaNote || 'Anexo enviado').slice(0, 160);
      const body = mention + ' ⏱️ Já se passaram 6 minutos sem resposta à ocorrência/pedido do caminhão ' + record.truck + '. Mensagem: ' + excerpt;
      if (contact && mentionId) await client.sendMessage(record.groupId, body, { mentions: [contact] });
      else await client.sendMessage(record.groupId, body);
      console.log('Alerta de 6 minutos enviado para:', record.truck);
    } catch (e) {
      console.error('Falha ao enviar alerta de 6 minutos', e.message);
    } finally {
      if (pendingReminders.get(record.senderId) === pending) pendingReminders.delete(record.senderId);
    }
  }, 6 * 60 * 1000);
  pendingReminders.set(record.senderId, pending);
}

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
  console.log('Grupos configurados:', JSON.stringify({
    entregas: getDeliveryGroupName(),
    fotos: state.stockSourceGroupName || 'pendente',
    representantes: state.repsGroupName || 'pendente'
  }));
  console.log('Configuração pendente ou pronta. Use /status no privado para conferir.');
});

async function privateReply(msg, text) {
  await client.sendMessage(msg.from, text);
}

function pendingStockFile(id) {
  return path.join(stockReviewDir, id + '.json');
}

function savePendingStock(item) {
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const pending = { ...item, id, createdAt: new Date().toISOString() };
  fs.writeFileSync(pendingStockFile(id), JSON.stringify(pending));
  return pending;
}

function readPendingStock(id) {
  const file = pendingStockFile(id);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listPendingStock() {
  return fs.readdirSync(stockReviewDir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5));
}

async function sendStockReview(pending) {
  if (!state.owner) {
    console.error('Foto de estoque pendente; falta vincular o responsável.');
    return;
  }
  const photo = new MessageMedia(pending.mimetype, pending.data, 'foto-estoque');
  const suggestion = pending.productName
    ? 'Sugestão: ' + pending.productName + (pending.packaging ? ' • ' + pending.packaging : '') + ' (confiança ' + Math.round((pending.confidence || 0) * 100) + '%).'
    : 'Não consegui identificar o produto com segurança.';
  const caption = suggestion + '\nConfira a foto. Para publicar, responda /aprovar ' + pending.id +
    '. Para corrigir, responda /produto ' + pending.id + ' NOME DO PRODUTO | EMBALAGEM.';
  await client.sendMessage(state.owner, photo, { caption });
}

async function publishStockArtwork(pending, productName, packaging) {
  if (!state.repsGroupId) throw new Error('O grupo dos representantes ainda não foi configurado.');
  const png = await createStockCard({
    photoBuffer: Buffer.from(pending.data, 'base64'),
    productName,
    packaging: packaging || ''
  });
  const artwork = new MessageMedia('image/png', png.toString('base64'), 'informativo-de-estoque.png');
  const caption = 'Informativo de estoque • ' + productName + (packaging ? ' • ' + packaging : '');
  await client.sendMessage(state.repsGroupId, artwork, { caption });
  fs.unlinkSync(pendingStockFile(pending.id));
}

async function publishPendingStock(msg, id, correctedName, correctedPackaging) {
  const pending = readPendingStock(id);
  if (!pending) return privateReply(msg, 'Não encontrei essa foto pendente. Envie /pendentes para ver a lista.');
  const productName = correctedName || pending.productName;
  const packaging = correctedPackaging || pending.packaging || '';
  if (!productName) return privateReply(msg, 'Ainda preciso do nome do produto. Use /produto ' + id + ' NOME DO PRODUTO | EMBALAGEM.');
  await publishStockArtwork(pending, productName, packaging);
  return privateReply(msg, 'Informativo de ' + productName + ' enviado ao grupo dos representantes.');
}

async function processStockPhoto(msg, chat) {
  if (!msg.hasMedia) return;
  const media = await msg.downloadMedia();
  if (!media || !media.data || !media.mimetype.startsWith('image/')) return;
  if (!state.repsGroupId) {
    const pending = savePendingStock({ mimetype: media.mimetype, data: media.data, productName: '', packaging: '', confidence: 0, sourceName: chat.name });
    await sendStockReview({ ...pending, reason: 'Grupo de representantes ainda não configurado.' });
    return;
  }
  if (!openai) {
    const pending = savePendingStock({ mimetype: media.mimetype, data: media.data, productName: '', packaging: '', confidence: 0, sourceName: chat.name });
    await sendStockReview({ ...pending, reason: 'Chave da API de IA pendente.' });
    return;
  }
  const product = await identifyProduct(openai, MODEL, media, (msg.body || '').trim());
  const pending = {
    mimetype: media.mimetype,
    data: media.data,
    productName: product.product_name,
    packaging: product.packaging,
    confidence: product.confidence,
    sourceName: chat.name,
    reason: product.reason
  };
  if (product.product_name && product.confidence >= 0.8 && !product.multiple_products) {
    const ready = savePendingStock(pending);
    await publishStockArtwork(ready, product.product_name, product.packaging);
    console.log('Informativo de estoque enviado:', product.product_name);
    return;
  }
  const review = savePendingStock(pending);
  await sendStockReview(review);
  console.log('Foto de estoque aguardando confirmação privada:', review.id);
}



function normalizeArchiveText(value) {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function dateFromQuestion(question) {
  const iso = String(question).match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return iso[1] + '-' + iso[2] + '-' + iso[3];
  const br = String(question).match(/\b(\d{1,2})[\/. -](\d{1,2})[\/. -](\d{2,4})\b/);
  if (br) {
    const year = br[3].length === 2 ? '20' + br[3] : br[3];
    return year + '-' + br[2].padStart(2, '0') + '-' + br[1].padStart(2, '0');
  }
  if (normalizeArchiveText(question).includes('ontem')) return dateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
  if (normalizeArchiveText(question).includes('hoje')) return dateKey();
  return null;
}

function recordsForQuestion(question) {
  const directory = path.join(DATA_DIR, 'messages');
  if (!fs.existsSync(directory)) return [];
  const targetDate = dateFromQuestion(question);
  const stop = new Set(['veja','teve','tinha','houve','alguma','algum','ocorrencia','ocorrencias','com','qual','quais','quando','onde','como','dia','data','cliente','item','itens','caminhao','caminhoes','para','por','favor','sobre','isso','aquele','aquela','tem','foi','sao','era','que','uma','uns','dos','das','nos','nas']);
  const terms = (normalizeArchiveText(question).replace(/\b\d{1,2}[\/. -]\d{1,2}[\/. -]\d{2,4}\b/g, ' ').replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ').match(/[a-z0-9]{3,}/g) || []).filter(term => !stop.has(term));
  const files = fs.readdirSync(directory).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort();
  let entries = [];
  for (const name of files) {
    const date = name.slice(0, 10);
    if (targetDate && date !== targetDate) continue;
    const lines = fs.readFileSync(path.join(directory, name), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        const haystack = normalizeArchiveText([item.truck, item.sender, item.text, item.mediaNote].filter(Boolean).join(' '));
        if (!targetDate && terms.length && !terms.some(term => haystack.includes(term))) continue;
        entries.push({ ...item, archiveDate: date });
      } catch {}
    }
  }
  if (targetDate && terms.length) {
    const matches = entries.filter(item => {
      const haystack = normalizeArchiveText([item.truck, item.sender, item.text, item.mediaNote].filter(Boolean).join(' '));
      return terms.some(term => haystack.includes(term));
    });
    if (matches.length) entries = matches;
  }
  if (!targetDate && !terms.length) entries = entries.slice(-100);
  return entries.slice(-200);
}

async function answerPrivateQuestion(msg) {
  if (!openai) return privateReply(msg, 'Ainda não consigo pesquisar as ocorrências: falta configurar a chave da API de IA no Railway.');
  const entries = recordsForQuestion(msg.body);
  if (!entries.length) {
    const day = dateFromQuestion(msg.body);
    return privateReply(msg, day
      ? 'Não encontrei mensagens arquivadas do grupo em ' + day + '. Só consigo pesquisar mensagens capturadas depois que o agente for ativado no grupo.'
      : 'Ainda não encontrei mensagens arquivadas que correspondam à consulta.');
  }
  const transcript = entries.map(item =>
    '[' + item.archiveDate + ' ' + (item.time || '') + '] Caminhão/placa: ' + (item.truck || item.sender || 'não identificado') +
    ': ' + (item.text || '(sem texto)') +
    (item.mediaNote ? ' [Anexo: ' + item.mediaNote + ']' : item.media ? ' [anexo sem análise]' : '')
  ).join('\n');
  const answer = await openai.responses.create({
    model: MODEL,
    store: false,
    instructions: 'Responda em português brasileiro, usando somente as mensagens arquivadas abaixo. Responda à pergunta do responsável sobre ocorrências por data, caminhão/placa, item ou cliente. Cite data, horário e caminhão/placa quando aparecerem. Não invente dados; se as mensagens não confirmarem a ocorrência, diga que não encontrou evidência. O histórico começa somente quando o agente passou a registrar o grupo.',
    input: 'Pergunta: ' + msg.body + '\nMensagens arquivadas:\n' + transcript
  });
  return privateReply(msg, answer.output_text || 'Não encontrei uma resposta nas mensagens arquivadas.');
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
      if (!state.owner || msg.from !== state.owner) return;
      if (msg.body.trim() === '/grupos') {
        const groups = (await client.getChats()).filter(c => c.isGroup);
        const list = groups.map((g, i) => (i + 1) + '. ' + g.name).join('\n');
        await privateReply(msg, list
          ? 'Grupos disponíveis:\n' + list + '\n\nConfigure com /grupo-entregas N, /grupo-fotos N e /grupo-representantes N.'
          : 'Não encontrei grupos. Adicione o número do agente aos grupos que serão usados e tente novamente.');
        return;
      }
      const command = msg.body.trim();
      const routed = command.match(/^\/grupo-(entregas|fotos|representantes)\s+(\d+)$/i);
      const legacy = command.match(/^\/grupo\s+(\d+)$/);
      if (routed || legacy) {
        const role = routed ? routed[1].toLowerCase() : 'entregas';
        const index = Number(routed ? routed[2] : legacy[1]) - 1;
        const groups = (await client.getChats()).filter(c => c.isGroup);
        const group = groups[index];
        if (!group) return privateReply(msg, 'Número de grupo inválido. Envie /grupos para ver a lista atual.');
        if (role === 'entregas') {
          state.deliveryGroupId = group.id._serialized;
          state.deliveryGroupName = group.name;
          state.groupId = group.id._serialized;
          state.groupName = group.name;
        } else if (role === 'fotos') {
          state.stockSourceGroupId = group.id._serialized;
          state.stockSourceGroupName = group.name;
        } else {
          state.repsGroupId = group.id._serialized;
          state.repsGroupName = group.name;
        }
        saveState();
        return privateReply(msg, 'Grupo ' + (role === 'fotos' ? 'de recebimento das fotos' : role === 'representantes' ? 'dos representantes' : 'de entregas') + ' configurado: ' + group.name + '.');
      }
      if (msg.body.trim() === '/pendentes') {
        const ids = listPendingStock();
        return privateReply(msg, ids.length ? 'Fotos aguardando confirmação: ' + ids.join(', ') : 'Não há fotos aguardando confirmação.');
      }
      const approval = msg.body.trim().match(/^\/aprovar\s+([a-z0-9-]+)$/i);
      if (approval) return publishPendingStock(msg, approval[1]);
      const correction = msg.body.trim().match(/^\/produto\s+([a-z0-9-]+)\s+(.+)$/i);
      if (correction) {
        const details = correction[2].split('|').map(value => value.trim());
        return publishPendingStock(msg, correction[1], details[0], details[1] || '');
      }
      if (msg.body.trim() === '/status') {
        return privateReply(msg, 'Entregas: ' + (getDeliveryGroupName()) +
          '; fotos: ' + (state.stockSourceGroupName || 'pendente') +
          '; representantes: ' + (state.repsGroupName || 'pendente') +
          '; resumo por caminhão às 22h (São Paulo); IA ' + (openai ? 'configurada' : 'aguardando chave da API') + '.');
      }
      if (msg.body.trim() === '/ajuda') {
        return privateReply(msg, 'Comandos: /vincular, /grupos, /grupo-entregas N, /grupo-fotos N, /grupo-representantes N, /status, /pendentes, /aprovar ID, /produto ID NOME | EMBALAGEM. Perguntas sobre ocorrências podem ser feitas neste privado.');
      }
      return answerPrivateQuestion(msg);
    }
    if (state.stockSourceGroupId && chat.id._serialized === state.stockSourceGroupId) {
      await processStockPhoto(msg, chat);
      return;
    }
    const deliveryId = getDeliveryGroupId();
    if (!deliveryId || chat.id._serialized !== deliveryId) return;
    const timestamp = new Date((msg.timestamp || Math.floor(Date.now() / 1000)) * 1000);
    const contact = await msg.getContact();
    const truck = contact.name || contact.shortName || contact.pushname || contact.number || 'Caminhão não identificado';
    const record = {
      at: timestamp.toISOString(),
      time: localTime(timestamp),
      sender: truck,
      truck,
      senderId: msg.author || contact.id?._serialized || '',
      groupId: chat.id._serialized,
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
    clearRemindersForResponse(record.senderId);
    if (await isOccurrenceOrHelp(record)) startSixMinuteReminder(record);
  } catch (e) {
    console.error('Falha ao processar mensagem', e.message);
  }
});

async function sendDailySummary() {
  const today = dateKey();
  const deliveryId = getDeliveryGroupId();
  const deliveryName = getDeliveryGroupName();
  if (!state.owner || !deliveryId) {
    console.log('Resumo não enviado: agente ainda não vinculado a um responsável e grupo de entregas.');
    return;
  }
  if (fs.existsSync(doneFile) && fs.readFileSync(doneFile, 'utf8').trim() === today) return;
  const file = dayFile(today);
  const entries = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
  if (!entries.length) {
    await client.sendMessage(state.owner, 'Fechamento de entregas • ' + today + '\nNenhuma mensagem foi registrada hoje no grupo ' + deliveryName + '.');
    fs.writeFileSync(doneFile, today);
    return;
  }
  if (!openai) {
    await client.sendMessage(state.owner, 'Fechamento de entregas • ' + today + '\nRecebi ' + entries.length + ' mensagens no grupo ' + state.groupName + ', mas a análise de IA ainda não está ligada. Configure OPENAI_API_KEY no Railway para receber o resumo classificado.');
    return;
  }
  const byTruck = new Map();
  for (const item of entries) {
    const truck = item.truck || item.sender || 'Caminhão não identificado';
    if (!byTruck.has(truck)) byTruck.set(truck, []);
    byTruck.get(truck).push(item);
  }
  const transcript = Array.from(byTruck.entries()).map(([truck, items]) =>
    'CAMINHÃO/PLACA: ' + truck + '\n' + items.map(m =>
      '[' + m.time + '] ' + (m.text || '(sem texto)') +
      (m.mediaNote ? ' [Anexo: ' + m.mediaNote + ']' : m.media ? ' [anexo sem análise]' : '')
    ).join('\n')
  ).join('\n\n');
  const answer = await openai.responses.create({
    model: MODEL, store: false,
    instructions: 'Você é um analista de ocorrências de entregas. Faça o resumo escrito em português brasileiro, separado por caminhão usando o nome e a placa registrados para quem enviou as mensagens. Para cada caminhão, indique entregas concluídas, ocorrências confirmadas, pendências e ações de acompanhamento. Considere atraso, endereço incorreto, cliente ausente, falta ou troca de produto, avaria, devolução e problemas de veículo. Não invente dados nem trate conversa sem evidência como ocorrência. Cite horário e detalhes do item/cliente quando estiverem nas mensagens. Seja claro e conciso. Se não houver ocorrência, diga isso para aquele caminhão.',
    input: 'Data local: ' + today + '\nGrupo: ' + deliveryName + '\nMensagens agrupadas por caminhão:\n' + transcript
  });
  await client.sendMessage(state.owner, 'RESUMO DE ENTREGAS • ' + today + '\n' + answer.output_text);
  fs.writeFileSync(doneFile, today);
  console.log('Resumo enviado às 22h para o responsável. Mensagens analisadas:', entries.length);
}
cron.schedule('0 22 * * *', () => sendDailySummary().catch(e => console.error('Falha no resumo diário', e.message)), { timezone: TZ });
console.log('Agente iniciado. Fechamento diário configurado para 22:00 em ' + TZ + '.');
client.initialize().catch(e => { console.error('Falha ao iniciar WhatsApp', e); process.exit(1); });
