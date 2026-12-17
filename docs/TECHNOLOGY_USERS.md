# Tecnologia · Usuários

## Navegação e acesso

A aba **Usuários** abre dentro de Tecnologia em `/setor/tecnologia?painel=users`.
Somente administradores ativos veem a opção e acessam a API. A permissão de gestão
do setor Tecnologia, sozinha, não autoriza a leitura de dados pessoais.
O botão **Editar cadastros e acessos** mantém o fluxo existente de `/home#users`.

A listagem tem busca por nome, login ou e-mail, filtros de situação e 25 usuários
por página. A ficha reúne os campos existentes do cadastro, contato pessoal,
endereço, admissão, permissões, carteira visível e atividade de login.
Não há um segundo cadastro: os dados vêm das tabelas existentes da plataforma.

## Limites explícitos das informações

| Campo | Fonte e interpretação |
| --- | --- |
| Senha cadastrada | Flag de existência do hash, nunca o hash nem o texto original. |
| Última alteração de senha | `platform_users.password_changed_at`; ausência de registro não é uma data estimada. |
| 2FA do TRIBUTO | **Não implementado** nesta versão. O login atual não executa desafio de segundo fator. A aba não adiciona 2FA. |
| 2FA da caixa de e-mail | **Não verificado**. Não há integração com o provedor para consultar essa configuração. |
| Encaminhamento de documentos | **Não verificado**, sem destino inventado. Configuração de SMTP de saída não comprova regra de encaminhamento da caixa postal. |
| Último login | Último evento `auth.login` disponível na auditoria. |
| Sessões não expiradas | Contagem de sessões persistidas ainda válidas, não uma indicação de pessoas online. |

A verificação real do encaminhamento e do 2FA da caixa exige uma integração
administrativa com o provedor de e-mail ou outra fonte autorizada e verificável.
Não foram criados botões que apenas marquem manualmente esses itens como ativos.
Nenhuma senha de e-mail, token SMTP, segredo de 2FA ou código de recuperação é
consultado, retornado ou registrado por este módulo.

## API

- `GET /v1/platform/technology/users?search=&status=all&page=1`
- `GET /v1/platform/technology/users/:id`
- `POST /v1/platform/technology/users/:id/reset-password`

A operação de redefinição exige sessão administrativa, CSRF e a senha atual do
administrador. A senha nova deve ter 12 a 128 caracteres, não pode repetir a atual
e é armazenada pelo mesmo `scrypt` usado no login. O corpo contém somente
`adminPassword` e `newPassword`; a confirmação acontece na interface.

Há limite compartilhado de cinco tentativas de reautenticação por administrador
na janela existente de cinco minutos, sem possibilidade de contornar o limite
alternando a conta-alvo. A transação revalida o administrador, seu hash, a conta-alvo
e as restrições de visibilidade de empresas antes da gravação. Ela substitui o hash,
atualiza a data, revoga as sessões persistidas e registra auditoria em conjunto.
Os sockets das sessões revogadas são desconectados após a confirmação da transação.
A redefinição não reativa contas e não muda papel, carteira ou permissões.
Contas administradoras usam o fluxo de alteração de senha do próprio perfil.
Não foi implementada obrigatoriedade de troca no próximo login.

## Proteção dos dados

Respostas têm `Cache-Control: no-store`; campos são selecionados explicitamente.
CNPJs ocultos para o administrador continuam ocultos. A interface usa `textContent`,
não armazena a ficha em localStorage/sessionStorage, aborta consultas ao sair e
descarta respostas antigas. Senhas digitadas são limpas após a operação, ao fechar
o formulário e ao desmontar a tela. Uma consulta lenta não substitui a ficha de
outra pessoa selecionada. Mutações não têm repetição automática após timeout.

Eventos de auditoria: `technology.users.list`, `technology.user.read`,
`user.password.reset` e `user.password.reset.denied`. Nenhum deles inclui senha,
hash ou conteúdo da ficha. A trilha registra o administrador real e o alvo.

## Validação

`node --test test/technology-users.test.mjs` cobre as regras de segurança, os filtros,
a paginação, a integração com sessão/CSRF, a transação, os status e as rotas estáticas.
A revisão local do componente em Chromium, com dados fictícios e API simulada,
verificou larguras de 1440 e 390 pixels, redefinição, tratamento de senha incorreta,
limpeza dos campos, respostas fora de ordem e descarte ao sair da tela.
Essa revisão não substitui a homologação autenticada no ambiente de publicação.
