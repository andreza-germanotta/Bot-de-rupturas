const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { BigQuery } = require('@google-cloud/bigquery');

// Carrega .env local sem exigir dependências adicionais
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
            const key = trimmed.slice(0, eqIdx).trim();
            const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
            if (!process.env[key]) process.env[key] = val;
        }
    });
}

// ========== BIGQUERY ==========
const DRY_RUN_BIGQUERY = process.env.DRY_RUN_BIGQUERY === 'true';
const bigquery = DRY_RUN_BIGQUERY ? null : new BigQuery();
const DATASET  = process.env.BQ_DATASET || 'suprimentos_pdv';
const TABLE    = process.env.BQ_TABLE   || 'registro_faltas';

// ========== PLANILHAS / CATÁLOGOS ==========
const URL_SKUS  = process.env.URL_SKUS_CSV  || '';
const URL_LOJAS = process.env.URL_LOJAS_CSV || '';

let LOJAS = [];
let SKUS = [];
const sessoes = {};
let client;
const TIMEOUT_SESSAO_MS = 30 * 60 * 1000; // 30 minutos

// ========== CARGA DE DADOS ==========
function baixarCSV(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            // Seguir redirecionamentos (301/302) do Google Sheets
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                return baixarCSV(res.headers.location).then(resolve).catch(reject);
            }
            res.setEncoding('utf8');
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(data));
        }).on('error', reject);
    });
}

function obterFonteCSV(urlConfigurada, arquivoExemplo) {
    if (urlConfigurada && urlConfigurada.startsWith('http') && !urlConfigurada.includes('SEU_ID_PLANILHA')) {
        return baixarCSV(urlConfigurada);
    }
    const localPath = path.join(__dirname, 'examples', arquivoExemplo);
    console.log(`📂 Usando catálogo local de exemplo: ${localPath}`);
    return Promise.resolve(fs.readFileSync(localPath, 'utf8'));
}

function parsearCSV(csv) {
    return csv.trim().split('\n').slice(1).map(linha => {
        const cols = [];
        let atual = '';
        let dentroAspas = false;
        for (let i = 0; i < linha.length; i++) {
            const ch = linha[i];
            if (ch === '"') { dentroAspas = !dentroAspas; continue; }
            if (ch === ',' && !dentroAspas) { cols.push(atual.trim()); atual = ''; continue; }
            if (ch === '\r') continue;
            atual += ch;
        }
        cols.push(atual.trim());
        return cols;
    });
}

async function carregarDados() {
    try {
        console.log('📥 Carregando catálogos de Lojas e SKUs...');
        const [csvLojas, csvSkus] = await Promise.all([
            obterFonteCSV(URL_LOJAS, 'lojas_exemplo.csv'),
            obterFonteCSV(URL_SKUS, 'skus_exemplo.csv')
        ]);

        LOJAS = parsearCSV(csvLojas)
            .filter(l => l[0] && l[0].trim())
            .map(l => ({
                codigo: l[0].trim(),
                nome:   (l[1] || '').trim(),
                canal:  (l[2] || 'LOJA').trim().toUpperCase()
            }));

        SKUS = parsearCSV(csvSkus)
            .filter(l => l[0] && l[1] && l[0].trim())
            .map(l => ({
                sku:        l[0].trim(),
                nome:       l[1].trim(),
                categoria:  (l[2] || 'OUTROS').trim().toUpperCase()
            }));

        console.log(`✅ ${LOJAS.length} lojas e ${SKUS.length} SKUs carregados em memória!`);
    } catch (e) {
        console.error('❌ Erro ao carregar catálogos:', e.message);
    }
}

// ========== HELPERS ==========
const canaisDisponiveis = () => [...new Set(LOJAS.map(l => l.canal))].sort();
const lojasPorCanal     = (canal) => LOJAS.filter(l => l.canal === canal);

// ========== LIMPEZA DE SESSÕES INATIVAS ==========
function limparSessoesInativas() {
    const agora = Date.now();
    for (const chatId of Object.keys(sessoes)) {
        if (agora - sessoes[chatId].ultimaAtividade > TIMEOUT_SESSAO_MS) {
            console.log(`🧹 Sessão expirada removida: ${chatId}`);
            delete sessoes[chatId];
        }
    }
}

// ========== BIGQUERY: SALVAR ==========
async function salvarRegistro(dados) {
    const linha = {
        telefone:       dados.telefone       || '',
        canal:          dados.canal          || '',
        loja:           dados.loja           || '',
        codigo_loja:    dados.codigoLoja     || '',
        categoria:      dados.categoria      || '',
        produto:        dados.produto        || '',
        sku:            dados.sku            || '',
        substituto:     dados.substituto     || '',
        sku_substituto: dados.skuSubstituto  || '',
        qtd_substituto: String(dados.qtdSubstituto || '0'),
        data:           BigQuery.timestamp(new Date()),
        data_formatada: dados.dataFormatada || ''
    };
    console.log('🏆REGISTRO:', JSON.stringify(linha, null, 2));
    if (DRY_RUN_BIGQUERY || !bigquery) {
        console.log(`🧪[DRY-RUN] Registro validado localmente (BigQuery desativado). SKU: ${linha.sku}`);
        return;
    }
    try {
        await bigquery.dataset(DATASET).table(TABLE).insert([linha]);
        console.log(`✅[BIGQUERY] Salvo! SKU: ${linha.sku} | Loja: ${linha.loja}`);
    } catch (e) {
        console.error('❌[BIGQUERY] Erro:', JSON.stringify(e.errors || e.message));
    }
}

// ========== BOT ==========
function criarBot() {
    client = new Client({
        authStrategy: new LocalAuth(),
        authTimeoutMs: 300000,
        puppeteer: {
            protocolTimeout: 300000,
            args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--memory-pressure-off']
        }
    });

    client.on('qr', qr => {
        console.log('\n📱ESCANEIE O QR CODE:\n');
        qrcode.generate(qr, { small: true });
    });

    client.on('ready', () => {
        console.log('\n======================================');
        console.log('🚀Robô Online!', new Date().toLocaleString('pt-BR'));
        console.log('======================================\n');
        setInterval(carregarDados, 60 * 60 * 1000);
        setInterval(limparSessoesInativas, 5 * 60 * 1000);
        setInterval(async () => {
            try {
                const state = await client.getState();
                console.log(`[HEARTBEAT] ${new Date().toLocaleTimeString('pt-BR')} - ${state}`);
                if (state !== 'CONNECTED') { client.destroy().catch(() => {}); setTimeout(criarBot, 15000); }
            } catch { client.destroy().catch(() => {}); setTimeout(criarBot, 15000); }
        }, 5 * 60 * 1000);
    });

    client.on('disconnected', reason => {
        console.log('⚠️DESCONECTADO:', reason);
        client.destroy().catch(() => {});
        setTimeout(criarBot, 15000);
    });

    client.on('message', async message => {
        if (message.from.includes('@g.us')) return;
        if (message.from === 'status@broadcast') return;
        if (message.from.includes('@broadcast')) return;

        const chatId = message.from;
        const texto  = message.body.trim();
        const textoL = texto.toLowerCase();

        console.log(`[RADAR] ${chatId}: "${texto}"`);
        const reply = txt => message.reply(txt);

        try {
            // — GATILHO —
            if (textoL === 'falta' || textoL === 'faltas' || textoL === 'registrar falta') {
                sessoes[chatId] = { passo: 1, dados: { telefone: chatId }, ultimaAtividade: Date.now() };
                const canais = canaisDisponiveis();
                let msg = "🏢*Central de Suprimentos*\n\n*1ª Pergunta:* Qual o seu canal?\n\n";
                canais.forEach((c, i) => msg += `*${i + 1}* - ${c}\n`);
                return reply(msg);
            }

            if (!sessoes[chatId]) return;
            const sessao = sessoes[chatId];
            sessao.ultimaAtividade = Date.now();
            const dados  = sessao.dados;

            // — PASSO 1: CANAL -
            if (sessao.passo === 1) {
                const canais = canaisDisponiveis();
                const idx = parseInt(texto) - 1;
                if (isNaN(idx) || !canais[idx]) return reply(`Opção inválida. Digite de 1 a ${canais.length}.`);
                dados.canal = canais[idx];
                sessao.passo = 2;
                const lojas = lojasPorCanal(dados.canal);
                sessao.lojasFiltradas = lojas;
                let msg = `✅Canal: *${dados.canal}*\n\n*2ª Pergunta:* Qual a sua loja?\n\n`;
                lojas.forEach((l, i) => msg += `*${i + 1}* - ${l.codigo} - ${l.nome}\n`);
                return reply(msg);
            }

            // — PASSO 2: LOJA _______________________________________
            if (sessao.passo === 2) {
                const lojas = sessao.lojasFiltradas;
                const idx = parseInt(texto) - 1;
                if (isNaN(idx) || !lojas[idx]) return reply(`Loja inválida. Digite de 1 a ${lojas.length}.`);
                const loja = lojas[idx];
                dados.loja = loja.nome;
                dados.codigoLoja = loja.codigo;
                sessao.passo = 3;
                return reply(
                    `✅Loja: *${loja.codigo} - ${loja.nome}*\n\n` +
                    `*3ª Pergunta:* Informe o *código do produto (SKU)*.\n` +
                    `Digite somente o código para consulta:`);
            }

            // — PASSO 3: RECEBE SOMENTE O SKU E CONSULTA _______________
            if (sessao.passo === 3) {
                const skuDigitado = texto.trim();

                // aceita somente código exato
                const produto = SKUS.find(s => s.sku === skuDigitado);

                if (!produto) {
                    return reply(
                        "❌Código do produto não encontrado.\n\n" +
                        "*3ª Pergunta:* Informe novamente o *código do produto (SKU)*.\n" +
                        "Digite somente o código:"
                    );
                }

                sessao.produtoPendente = produto;
                sessao.passo = 3.1;

                return reply(
                    `🔎 Produto encontrado:\n` +
                    `📦 *${produto.nome}*\n` +
                    `🏷️ SKU: *${produto.sku}*\n\n` +
                    `Confirma este produto?\n` +
                    `*1* - Sim\n` +
                    `*2* - Não`
                );
            }

            // — PASSO 3.1: CONFIRMAÇÃO DO PRODUTO ______________________
            if (sessao.passo === 3.1) {
                if (texto === '1') {
                    const prod = sessao.produtoPendente;

                    dados.produto = prod.nome;
                    dados.sku = prod.sku;
                    dados.categoria = prod.categoria;

                    delete sessao.produtoPendente;
                    sessao.passo = 4;

                    return reply(
                        `✅Produto confirmado: *${prod.nome}* (SKU: ${prod.sku})\n\n` +
                        `*4ª Pergunta:* O cliente levou um substituto?\n` +
                        `*1* - Sim\n` +
                        `*2* - Não`
                    );
                }

                if (texto === '2') {
                    delete sessao.produtoPendente;
                    sessao.passo = 3;

                    return reply(
                        `Certo, vamos tentar novamente.\n\n` +
                        `*3ª Pergunta:* Informe o *código do produto (SKU)*.\n` +
                        `Digite somente o código:`
                    );
                }

                return reply("Digite *1* para Sim ou *2* para Não.");
            }

            // — PASSO 4: SUBSTITUTO SIM/NÃO _________________________
            if (sessao.passo === 4) {
                if (texto === '2') {
                    dados.substituto      = 'Nenhum';
                    dados.skuSubstituto   = '';
                    dados.qtdSubstituto   = '0';
                    dados.data            = new Date().toISOString();
                    dados.dataFormatada   = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
                    await salvarRegistro(dados);
                    delete sessoes[chatId];
                    return reply(
                        `🏆*Venda Perdida Registrada!*\n\n` +
                        `📍Canal: ${dados.canal} | Loja: ${dados.codigoLoja} - ${dados.loja}\n` +
                        `📦Produto: ${dados.produto} (${dados.sku})\n` +
                        `🔄Substituto: Nenhum\n` +
                        `Obrigado pelo registro! 🙏`
                    );
                }
                if (texto === '1') {
                    sessao.passo = 5;
                    return reply("Qual o produto substituto?\nDigite parte do nome ou código SKU:");
                }
                return reply("Digite *1* para Sim ou *2* para Não.");
            }

            // — PASSO 5: BUSCA SUBSTITUTO ____________________________
            if (sessao.passo === 5) {
                const res = SKUS.filter(s =>
                    s.nome.toLowerCase().includes(textoL) || s.sku.includes(texto)
                ).slice(0, 6);
                if (res.length === 0) return reply("❌Produto não encontrado. Tente outro nome ou SKU.");
                if (res.length === 1) {
                    dados.substituto   = res[0].nome;
                    dados.skuSubstituto = res[0].sku;
                    sessao.passo = 6;
                    return reply(`✅Substituto: *${res[0].nome}* (SKU: ${res[0].sku})\n\n*5ª Pergunta:* Quantas unidades o cliente pediu de produto substituto?`);
                }
                sessao.passo = 5.5; sessao.cache = res;
                let msg = "Opções de substituto:\n\n";
                res.forEach((r, i) => msg += `*${i + 1}* - [${r.sku}] ${r.nome}\n`);
                return reply(msg);
            }

            // — PASSO 5.5: DESEMPATE SUBSTITUTO ______________________
            if (sessao.passo === 5.5) {
                const idx = parseInt(texto) - 1;
                if (isNaN(idx) || !sessao.cache[idx]) return reply("Opção inválida.");
                const prod = sessao.cache[idx];
                dados.substituto = prod.nome;
                dados.skuSubstituto = prod.sku;
                sessao.passo = 6;
                return reply(`✅Substituto: *${prod.nome}* (SKU: ${prod.sku})\n\n*5ª Pergunta:* Quantas unidades o cliente pediu de produto substituto?`);
            }

            // — PASSO 6: QUANTIDADE + REGISTRO FINAL _____________
            if (sessao.passo === 6) {
                const qtd = parseInt(texto);
                if (isNaN(qtd) || qtd <= 0) return reply("⚠️ Digite um número válido (ex: 1, 2, 3...).");
                dados.qtdSubstituto = String(qtd);
                dados.data          = new Date().toISOString();
                dados.dataFormatada = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
                await salvarRegistro(dados);
                delete sessoes[chatId];
                return reply(
                    `🏆*Venda Perdida Registrada!*\n\n` +
                    `📍Canal: ${dados.canal} | Loja: ${dados.codigoLoja} - ${dados.loja}\n` +
                    `📦Produto: ${dados.produto} (${dados.sku})\n` +
                    `🔄Substituto: ${dados.substituto} (${dados.skuSubstituto})\n` +
                    `📊Qtd substituto: ${dados.qtdSubstituto} un\n\n` +
                    `Obrigado pelo registro! 🙏`
                );
            }

        } catch (e) {
            console.error("ERRO:", e.message);
            return reply("❌Ocorreu um erro. Digite *falta* para recomeçar.");
        }
    });

    client.initialize();
}

// ========== START ==========
carregarDados().then(() => criarBot());