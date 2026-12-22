# 🤖 Pipeline de Captura de Rupturas no PDV (WhatsApp Bot → Google BigQuery → Power BI)

![Node.js](https://img.shields.io/badge/Node.js-18+-339933?style=for-the-badge&logo=node.js&logoColor=white)
![Google BigQuery](https://img.shields.io/badge/Google_BigQuery-Data_Warehouse-4285F4?style=for-the-badge&logo=google-cloud&logoColor=white)
![Power BI](https://img.shields.io/badge/Power_BI-DirectQuery_Analytics-F2C811?style=for-the-badge&logo=powerbi&logoColor=black)
![GCP Compute Engine](https://img.shields.io/badge/GCP-Compute_Engine_VM-EA4335?style=for-the-badge&logo=google-cloud&logoColor=white)

Solução ponta a ponta de **Coleta de Dados Operacionais, Engenharia de Dados em Nuvem e Business Intelligence**. Utiliza um chatbot conversacional no WhatsApp (onde a equipe de loja já atua) para capturar eventos de **ruptura de gôndola / vendas perdidas** em tempo real, realizando *streaming insert* no **Google BigQuery** para alimentar painéis executivos em **DirectQuery no Microsoft Power BI**.

---

## 🎯 O Problema de Negócio & Valor Analítico

No varejo físico e na venda direta, o ERP tradicional registra apenas **o que foi vendido** — ele é cego para **a demanda reprimida** (clientes que procuraram um SKU sem estoque e desistiram ou migraram para um item substituto).

- **Fricção Zero na Ponta:** Em vez de formulários web lentos que os vendedores abandonam no balcão, o registro ocorre em **menos de 20 segundos via WhatsApp**, com validação exata de SKU em memória.
- **Mensuração Real de Perda vs. Retenção:** Captura se o cliente aceitou um **produto substituto** (e a quantidade convertida) ou se houve **venda perdida líquida**.
- **Decisão em Tempo Real:** Abastece a equipe de Compras e Planejamento com indicadores ao vivo para remanejamento emergencial entre lojas e ajuste de pedidos de reposição.

---

## 🏗️ Arquitetura em Nuvem & Fluxo de Dados

```mermaid
flowchart LR
    subgraph Edge["Operação de Loja (PDV)"]
        ATD["Vendedor / Balcão (WhatsApp)"]
    end

    subgraph GCP["Google Cloud Platform"]
        VM["Compute Engine VM (Node.js + Headless Puppeteer + PM2)"]
        MEM["Cache RAM (Catálogo SKUs & Lojas)"]
        BQ[("Google BigQuery (Tabela Particionada)")]
    end

    subgraph Ops["Gestão de Catálogo"]
        GS["Google Sheets CSV (Backoffice)"]
    end

    subgraph BI["Camada de BI"]
        SQL["Views Analíticas SQL (Curva ABC / Pareto)"]
        PBI["Power BI (DirectQuery)"]
    end

    GS -->|"Sync Horário HTTP"| MEM
    ATD <-->|"Máquina de Estados"| VM
    MEM <-->|"Lookup < 1ms"| VM
    VM -->|"Streaming Insert (IAM ADC)"| BQ
    BQ --> SQL --> PBI
```

---

## 🧠 Destaques Técnicos (Dados, BI & Automação)

### 1. Modelagem Analítica no Google BigQuery (`sql/bigquery_schema_and_kpis.sql`)
- **Otimização de Custos e Performance:** Tabela fato `suprimentos_pdv.registro_faltas` modelada com `PARTITION BY DATE(data)` e `CLUSTER BY canal, codigo_loja, categoria`, reduzindo drasticamente o volume de bytes escaneados nas consultas `DirectQuery` do Power BI.
- **Camada Semântica SQL Pronta para BI:**
  - `vw_curva_abc_rupturas`: Classificação de Pareto (**Curva ABC**) utilizando *Window Functions* (`SUM(...) OVER (ORDER BY ...)`) para isolar os 20% de SKUs responsáveis por 80% das rupturas.
  - `vw_kpis_ruptura_por_pdv`: Cálculo diário de **Taxa de Recuperação via Substituto (%)** vs. **Perda Total** por canal e unidade.

### 2. Segurança em Nuvem sem Chaves Expostas (IAM Application Default Credentials)
- Na VM do Google Compute Engine, a autenticação do SDK `@google-cloud/bigquery` utiliza **Service Account nativa anexada à instância** com papel restrito (`BigQuery Data Editor`), eliminando arquivos `.json` de credenciais no servidor ou no código-fonte.

### 3. Alta Disponibilidade & Baixa Latência
- **Lookup em Memória RAM:** Sincroniza catálogos publicados pelo Backoffice a cada 60 minutos, respondendo às consultas de SKU no WhatsApp em sub-milissegundos sem onerar o banco analítico.
- **Auto-Healing & Gestão de Sessão:** *Heartbeat* ativo a cada 5 minutos com reconexão automática do cliente headless (`puppeteer`) e coletor de lixo para expirar sessões conversacionais inativas após 30 minutos.

---

## 🚀 Como Executar Localmente (Modo Teste / Dry-Run)

O projeto conta com catálogos CSV fictícios em `./examples/` e a flag `DRY_RUN_BIGQUERY=true`, permitindo testar toda a máquina de estados conversacional localmente mesmo sem configurar um projeto no GCP:

```bash
# 1. Clone o repositório e instale as dependências
git clone https://github.com/andreza-germanotta/Bot-de-rupturas.git
cd Bot-de-rupturas
npm install

# 2. Configure o ambiente local em modo Dry-Run (usa os CSVs de ./examples/)
cp .env.example .env
# Edite DRY_RUN_BIGQUERY=true no arquivo .env para validar sem gravar no BigQuery

# 3. Inicie o bot e escaneie o QR Code exibido no terminal
npm start
```

Para implantar a camada analítica no Google Cloud, execute o script [`sql/bigquery_schema_and_kpis.sql`](./sql/bigquery_schema_and_kpis.sql) no console do **BigQuery** e conecte o **Power BI** via conector nativo *Google BigQuery (DirectQuery)*.

---

## 📂 Estrutura do Repositório

```text
Bot-de-rupturas/
├── examples/                         # Catálogos CSV fictícios (Lojas e SKUs) para execução local imediata
│   ├── lojas_exemplo.csv
│   └── skus_exemplo.csv
├── sql/                              # DDL BigQuery (Particionamento/Clustering) e Views SQL de KPIs/Curva ABC
│   └── bigquery_schema_and_kpis.sql
├── bot.js                            # Motor conversacional (State Machine), cache em memória e ingestão BigQuery
├── .env.example                      # Template de configuração de ambiente
├── package.json
└── README.md
```
