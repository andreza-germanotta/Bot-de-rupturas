-- =============================================================================
-- MODELAGEM DATA WAREHOUSE (GOOGLE BIGQUERY) & CAMADA ANALÍTICA PARA POWER BI
-- Projeto: Pipeline de Captura de Rupturas / Vendas Perdidas no PDV
-- =============================================================================

-- 1. Tabela Fato Particionada e Clusterizada (Otimização de Custo no DirectQuery)
CREATE TABLE IF NOT EXISTS `suprimentos_pdv.registro_faltas` (
  telefone       STRING    OPTIONS(description="Identificador hash/chat do operador no PDV"),
  canal          STRING    OPTIONS(description="Canal comercial: LOJA ou VD"),
  loja           STRING    OPTIONS(description="Nome da unidade comercial"),
  codigo_loja    STRING    OPTIONS(description="Código identificador do PDV"),
  categoria      STRING    OPTIONS(description="Categoria mercadológica do SKU"),
  produto        STRING    OPTIONS(description="Descrição do produto em ruptura"),
  sku            STRING    OPTIONS(description="Código SKU do item indisponível"),
  substituto     STRING    OPTIONS(description="Descrição do item substituto aceito ou 'Nenhum'"),
  sku_substituto STRING    OPTIONS(description="Código SKU do produto substituto"),
  qtd_substituto STRING    OPTIONS(description="Quantidade convertida no item substituto"),
  data           TIMESTAMP OPTIONS(description="Timestamp UTC da ingestão via streaming"),
  data_formatada STRING    OPTIONS(description="Data/hora local formatada (America/Sao_Paulo)")
)
PARTITION BY DATE(data)
CLUSTER BY canal, codigo_loja, categoria;


-- 2. View Analítica: Curva ABC (Pareto) de SKUs com Maior Incidência de Ruptura
CREATE OR REPLACE VIEW `suprimentos_pdv.vw_curva_abc_rupturas` AS
WITH base_sku AS (
  SELECT
    sku,
    ANY_VALUE(produto) AS produto,
    ANY_VALUE(categoria) AS categoria,
    COUNT(*) AS total_ocorrencias,
    COUNTIF(substituto = 'Nenhum' OR substituto = '') AS vendas_perdidas_liquidas,
    COUNTIF(substituto != 'Nenhum' AND substituto != '') AS vendas_recuperadas_substituto
  FROM `suprimentos_pdv.registro_faltas`
  GROUP BY sku
),
acumulado AS (
  SELECT
    *,
    SUM(total_ocorrencias) OVER () AS total_geral,
    SUM(total_ocorrencias) OVER (
      ORDER BY total_ocorrencias DESC, sku ASC
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS ocorrencias_acumuladas
  FROM base_sku
)
SELECT
  sku,
  produto,
  categoria,
  total_ocorrencias,
  vendas_perdidas_liquidas,
  vendas_recuperadas_substituto,
  ROUND(SAFE_DIVIDE(ocorrencias_acumuladas, total_geral) * 100, 2) AS pct_acumulado,
  CASE
    WHEN SAFE_DIVIDE(ocorrencias_acumuladas, total_geral) <= 0.80 THEN 'A'
    WHEN SAFE_DIVIDE(ocorrencias_acumuladas, total_geral) <= 0.95 THEN 'B'
    ELSE 'C'
  END AS classe_abc
FROM acumulado
ORDER BY total_ocorrencias DESC;


-- 3. View Analítica: Taxa de Retenção por Substituto vs. Perda Líquida por Canal e PDV
CREATE OR REPLACE VIEW `suprimentos_pdv.vw_kpis_ruptura_por_pdv` AS
SELECT
  DATE(data, "America/Sao_Paulo") AS data_referencia,
  canal,
  codigo_loja,
  loja,
  categoria,
  COUNT(*) AS qtd_registros_ruptura,
  COUNTIF(substituto = 'Nenhum' OR substituto = '') AS qtd_perda_total,
  COUNTIF(substituto != 'Nenhum' AND substituto != '') AS qtd_convertida_substituto,
  ROUND(
    SAFE_DIVIDE(
      COUNTIF(substituto != 'Nenhum' AND substituto != ''),
      COUNT(*)
    ) * 100,
    2
  ) AS taxa_recuperacao_pct
FROM `suprimentos_pdv.registro_faltas`
GROUP BY 1, 2, 3, 4, 5;
