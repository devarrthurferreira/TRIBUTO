# Cobrança de Documentos e Auditoria Fiscal

**Fiscal → Workspace → Cobrança de Documentos**, também na ficha da empresa. Selecione a competência e execute a auditoria individual ou em lote (até 25 empresas por página). O sistema não envia cobranças automaticamente.

## Permissões e segregação

Administradores veem as empresas ativas autorizadas pelas regras de sigilo existentes; os demais usuários veem exclusivamente os CNPJs atribuídos. O modo de acesso geral de outros módulos não amplia a carteira das rotas `/fiscal/*`.

- `fiscalDocumentsRead` e `fiscalAuditRead`: consulta.
- `fiscalAuditRun`: iniciar ou reprocessar (edição).
- `fiscalAuditApprove`: registrar revisão e criar cobrança (gerenciamento).

O servidor valida sessão, CSRF, permissão, cadastro, carteira, visibilidade e CNPJ completo. Revalida durante a execução e dentro da transação de revisão/cobrança. Não altera acessos cadastrados fora do Fiscal.

## Integrações

- **Questor**: reaproveita os documentos locais, a proveniência e o estado dos agentes nWeb/Q-Drive. A presença em uma fonte Questor **não comprova escrituração**. Para atestar escrituração é indispensável homologar a consulta correspondente do módulo Fiscal/nWeb ou SYN.
- **GOB**: reaproveita estado da coleta e vínculo confirmado, sem nova consulta por auditoria; indisponibilidade não implica regularidade.
- **SIEG**: adaptador de leitura direta opcional. Configurar `SIEG_API_KEY` somente no ambiente seguro do servidor/hPanel, nunca no código, navegador ou logs. Sem chave, a coleta permanece incompleta, mas registros locais são analisados. A origem HTTPS é fixa e não segue redirecionamentos. Gera JWT em `POST /api/v1/create-jwt` (modo direto), reutiliza por até 23 horas, consulta `/api/v1/contar-xmls` e `/api/v1/baixar-xmls` com Take/Skip e filtros por emitente/destinatário e, para CT-e, remetente/tomador. Processa eventos, paginação, contagem antes/depois, deduplicação, 429 e cadência conservadora persistida no banco. Não compartilhar a mesma chave com coletores que consumam o limite sem coordenação.

Documentação oficial: https://integracoes.sieg.com/clientes-sieg/docs/introducao e https://integracoes.sieg.com/clientes-sieg/docs/baixar-xmls. Confirmar formato do token/arquivo com a conta contratada. Formato inesperado ou falha de fonte não é convertido em zero.

## Processamento e armazenamento

A fila usa lock do banco para serializar trabalhadores. A coleta permite no máximo 100 mil documentos por filtro/modelo/competência; volumes maiores devem ser tratados em homologação. A competência do mês em andamento termina no dia atual de Brasília. A interface mostra progresso, erros e resultado parcial. Uma interrupção reinicia a geração interrompida; histórico das gerações concluídas é preservado.

Tabelas `platform_fiscal_audit_*` são criadas de modo aditivo, sem alterar documentos, cálculos ou escriturações previamente existentes. ZIPs são lidos em memória, sem extrair para um caminho de disco: validação estrutural, nomes, acesso restrito, CRC e limites de tamanho/expansão. XMLs têm limites de complexidade e DTD/entidades são bloqueados; somente metadados, hash, resumo e alertas são gravados. Dados de estágio são removidos ao concluir. Logs de Tecnologia registram ações de fila, conclusão, revisão e cobrança sem credenciais ou XML bruto. O histórico precisa seguir a política de retenção e backup protegido da Maximum.

## Limites fiscais

A versão 2026-12-15.1 verifica identidade, competência, chave e dígito verificador onde aplicável, protocolo, presença de assinatura, itens, formato CFOP/NCM, CST/CSOSN do ICMS, valores decimais, indTot, composição indicativa dos totais, classificação IBS/CBS quando presente, eventos vinculados e possíveis saltos de séries. CT-e e NFS-e nacional possuem verificações estruturais limitadas. NFS-e municipal com layout diverso e CNPJ alfanumérico não foram homologados para o adaptador SIEG.

**A conferência é preliminar.** Ausência de alertas não comprova assinatura criptográfica, aderência a XSD vigente, validade material de CFOP/NCM, cálculo de tributos (inclusive IBS/CBS/IS), regime histórico, cobertura absoluta ou escrituração. Não usar para aprovar automaticamente apurações, obrigações, cancelamentos ou manifestações. Divergências tributárias exigem análise fiscal. O sistema nunca atribui conformidade automática.

## Cobrança

Diferença entre fontes é pendência interna, não cobrança automática. Coleta incompleta não permite confirmar ausência de movimento. Para cobrar, o gestor fiscal precisa registrar a ausência confirmada por evidência manual, descrever os documentos e confirmar a solicitação. Usa o fluxo existente do App Cliente, departamento Fiscal, com módulo Documentos ativo. Criação e vínculo ficam na mesma transação. Há uma solicitação de auditoria por empresa/CNPJ/competência, inclusive após reprocessamento; solicitações adicionais independentes devem seguir o fluxo já existente. Nenhum e-mail/WhatsApp é disparado automaticamente.

## Homologação

1. Implantar em ambiente de teste com backup e dados fictícios/anonimizados. Verificar criação das tabelas e execução da fila.
2. Executar `npm ci`, `npm run build`, `npm test`. Testar segregação, perfil de acesso geral fora do Fiscal, sigilo e revogação durante coleta.
3. Configurar chave SIEG autorizada apenas no servidor de teste. Conferir token, contagens, formatos e eventos reais da conta.
4. Comparar uma competência fechada de empresas de comércio, indústria e serviços com a escrituração do Questor. Homologar as regras e os schemas atuais com responsável fiscal.
5. Validar retenção, backup e acesso a dados. Validar uma solicitação no App Cliente sem envio externo.
6. Somente depois liberar para a carteira real, com monitoramento dos logs.
