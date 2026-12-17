const LEVELS = { view: 'Visualização', edit: 'Edição', manage: 'Gestão' };
const ACTIONS = {
  workItemRead: 'Consultar atividades', workItemCreate: 'Criar atividades', workItemUpdate: 'Editar atividades',
  sectorTalkRead: 'Consultar Talk', sectorTalkSend: 'Enviar no Talk', whatsappRead: 'Consultar WhatsApp',
  whatsappReply: 'Responder WhatsApp', whatsappTicketUpdate: 'Atualizar atendimentos', fiscalDocumentsRead: 'Consultar documentos fiscais',
  marketingCrmRead: 'Consultar CRM', marketingCrmManage: 'Gerenciar CRM', marketingStoryRead: 'Consultar stories',
  marketingStoryManage: 'Gerenciar stories', clubMoodRead: 'Consultar clima', smtpManage: 'Gerenciar SMTP',
  clientAppManage: 'Gerenciar App Cliente', agentRead: 'Consultar agentes', agentManage: 'Gerenciar agentes',
  dossierRead: 'Consultar dossiês', dossierCreate: 'Criar dossiês', dossierLink: 'Vincular dossiês',
  dossierFeesRead: 'Consultar honorários', dossierFees: 'Editar honorários', clientDocumentRead: 'Consultar documentos de clientes',
  clientDocumentCreate: 'Solicitar documentos', clientDocumentManage: 'Gerenciar documentos',
};

export function userStatus(person) {
  if (person.accessPending) return ['Cadastro pendente', 'pending'];
  return person.active ? ['Ativo', 'active'] : ['Inativo', 'inactive'];
}
export function securityLabel(item) {
  if (item?.status === 'not_implemented') return 'Não implementado';
  if (item?.status === 'verified' && item.enabled === true) return 'Ativo';
  if (item?.status === 'verified' && item.enabled === false) return 'Inativo';
  return 'Não verificado';
}
export function userDate(value, withTime = false) {
  if (!value) return 'Não informado';
  const parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T12:00:00Z' : value);
  if (Number.isNaN(parsed.getTime())) return 'Não informado';
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short',
    ...(withTime ? { timeStyle: 'short' } : {}) }).format(parsed);
}
export function validPasswordReset(newPassword, confirmation) {
  if (newPassword.length < 12 || newPassword.length > 128) return 'A nova senha deve ter entre 12 e 128 caracteres.';
  if (newPassword !== confirmation) return 'A confirmação da nova senha não confere.';
  return '';
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
function button(label, action, primary = false) {
  const node = el('button', 'button ' + (primary ? 'button-primary' : 'button-quiet'), label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
function fieldList(entries) {
  const list = el('dl', 'tu-fields');
  for (const [label, value] of entries) {
    const field = el('div');
    field.append(el('dt', '', label), el('dd', '', value === null || value === undefined || value === '' ? 'Não informado' : value));
    list.append(field);
  }
  return list;
}
function card(title, entries) {
  const node = el('section', 'tu-card');
  node.append(el('h3', '', title));
  if (entries) node.append(fieldList(entries));
  return node;
}
function badge(person) {
  const [label, tone] = userStatus(person);
  return el('span', 'tu-badge tu-' + tone, label);
}
function passwordInput(label, autocomplete) {
  const wrapper = el('label', 'tu-input-label', label);
  const input = el('input');
  input.type = 'password'; input.required = true; input.maxLength = 128;
  input.autocomplete = autocomplete;
  if (autocomplete === 'new-password') input.minLength = 12;
  wrapper.append(input);
  return { wrapper, input };
}

/** Private data lives only in this mounted view. Each GET has its own cancellation/version guard. */
export function mountTechnologyUsers(root, { request, onAuthError = () => {}, onManageAccess = () => {} }) {
  let disposed = false, page = 1, pages = 1, selectedId = null, sequence = 0, directorySequence = 0;
  let directoryAbort, detailAbort, searchTimer, mutationBusy = false;
  let modules = new Map();
  const controllers = new Set();
  const requestTimers = new Set();
  const shell = el('div', 'technology-users');
  const header = el('header', 'tu-header');
  const title = el('div');
  title.append(el('span', 'tu-eyebrow', 'TECNOLOGIA / ADMINISTRAÇÃO'), el('h1', '', 'Usuários'),
    el('p', '', 'Cadastro, acessos e situação de segurança da equipe.'));
  header.append(title, button('Editar cadastros e acessos', onManageAccess));
  const privacy = el('p', 'tu-privacy', 'Área restrita a administradores. As consultas e redefinições são registradas na auditoria.');
  const layout = el('div', 'tu-layout');
  const directory = el('aside', 'tu-directory');
  directory.setAttribute('aria-label', 'Buscar usuários');
  const filters = el('form', 'tu-filters');
  const searchLabel = el('label', 'tu-input-label', 'Buscar pessoa');
  const search = el('input'); search.type = 'search'; search.maxLength = 100;
  search.placeholder = 'Nome, usuário ou e-mail'; search.autocomplete = 'off';
  searchLabel.append(search);
  const filterLabel = el('label', 'tu-input-label', 'Situação do cadastro');
  const status = el('select');
  for (const [value, label] of [['all', 'Todos'], ['active', 'Ativos'], ['inactive', 'Inativos'], ['pending', 'Cadastro pendente']]) {
    const option = el('option', '', label); option.value = value; status.append(option);
  }
  filterLabel.append(status); filters.append(searchLabel, filterLabel);
  const count = el('p', 'tu-count', 'Carregando usuários…'); count.setAttribute('aria-live', 'polite');
  const rows = el('div', 'tu-users-list');
  const pagination = el('nav', 'tu-pagination'); pagination.setAttribute('aria-label', 'Páginas de usuários');
  const previous = button('Anterior', () => { if (page > 1) { page--; void loadDirectory(); } });
  const next = button('Próxima', () => { if (page < pages) { page++; void loadDirectory(); } });
  const pageText = el('span');
  pagination.append(previous, pageText, next);
  directory.append(filters, count, rows, pagination);
  const detail = el('div', 'tu-detail'); detail.setAttribute('aria-label', 'Ficha do usuário');
  detail.append(el('div', 'tu-empty', 'Selecione uma pessoa para consultar a ficha completa.'));
  layout.append(directory, detail); shell.append(header, privacy, layout); root.replaceChildren(shell);

  function handleError(error, host) {
    if (disposed) return;
    if (error.status === 401 && error.code !== 'INVALID_CREDENTIALS') { onAuthError(error); return; }
    const message = el('p', 'tu-error', error.message || 'Não foi possível carregar os dados.');
    message.setAttribute('role', 'alert'); host.append(message);
  }
  async function timedRequest(path, options = {}) {
    const controller = options.controller || new AbortController();
    controllers.add(controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 15_000);
    requestTimers.add(timeout);
    try { return await request(path, { ...options, controller: undefined, signal: controller.signal }); }
    catch (error) {
      if (timedOut) throw new Error(options.method === 'POST'
        ? 'A confirmação não chegou. A senha pode ter sido alterada. Reabra a ficha e confira antes de tentar novamente.'
        : 'A consulta demorou além do esperado. Tente atualizar.');
      throw error;
    } finally { clearTimeout(timeout); requestTimers.delete(timeout); controllers.delete(controller); }
  }
  function clearSelection() {
    sequence++; selectedId = null; detailAbort?.abort();
    detail.replaceChildren(el('div', 'tu-empty', 'Selecione uma pessoa para consultar a ficha completa.'));
  }
  async function loadDirectory() {
    const version = ++directorySequence;
    directoryAbort?.abort(); directoryAbort = new AbortController();
    previous.disabled = next.disabled = true;
    count.textContent = 'Carregando usuários…';
    rows.replaceChildren();
    const query = new URLSearchParams({ search: search.value.trim(), status: status.value, page: String(page) });
    try {
      const data = await timedRequest('/technology/users?' + query, { controller: directoryAbort });
      if (disposed || version !== directorySequence) return;
      modules = new Map(data.modules.map(module => [module.id, module.label]));
      page = data.page; pages = data.pages;
      count.textContent = data.total + (data.total === 1 ? ' usuário encontrado' : ' usuários encontrados');
      pageText.textContent = `${page} / ${pages}`;
      previous.disabled = mutationBusy || page <= 1; next.disabled = mutationBusy || page >= pages;
      if (!data.users.length) rows.append(el('p', 'tu-empty', 'Nenhum usuário corresponde aos filtros.'));
      for (const person of data.users) {
        const row = el('button', 'tu-user'); row.type = 'button'; row.dataset.userId = person.id;
        row.setAttribute('aria-pressed', String(selectedId === person.id));
        row.setAttribute('aria-label', 'Ver cadastro de ' + person.name);
        const avatar = el('span', 'tu-avatar', String(person.name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase());
        avatar.setAttribute('aria-hidden', 'true');
        const identity = el('span', 'tu-identity');
        identity.append(el('strong', '', person.name), el('span', '', person.email || person.username || 'Sem acesso cadastrado'), badge(person));
        row.append(avatar, identity);
        row.addEventListener('click', () => { if (!mutationBusy) void loadDetail(person.id, true); });
        row.disabled = mutationBusy;
        rows.append(row);
      }
    } catch (error) {
      if (disposed || version !== directorySequence) return;
      count.textContent = 'Consulta indisponível'; pageText.textContent = '';
      handleError(error, rows); rows.append(button('Tentar novamente', () => void loadDirectory()));
    }
  }
  async function loadDetail(id, focus = false) {
    const version = ++sequence;
    detailAbort?.abort(); detailAbort = new AbortController(); selectedId = id; detailData = undefined;
    for (const row of rows.querySelectorAll('[data-user-id]')) row.setAttribute('aria-pressed', String(row.dataset.userId === id));
    detail.replaceChildren(el('p', 'tu-empty', 'Carregando ficha…'));
    detail.setAttribute('aria-busy', 'true');
    try {
      const data = await timedRequest('/technology/users/' + encodeURIComponent(id), { controller: detailAbort });
      if (disposed || version !== sequence) return;
      renderDetail(data);
      if (focus) detail.querySelector('h2')?.focus({ preventScroll: true });
    } catch (error) {
      if (disposed || version !== sequence) return;
      detail.replaceChildren(); handleError(error, detail);
      detail.append(button('Atualizar ficha', () => void loadDetail(id)));
    } finally { if (!disposed && version === sequence) detail.removeAttribute('aria-busy'); }
  }
  function renderDetail(data) {
    const { user, profile: p, security, activity } = { ...data, security: data.user.security };
    detail.replaceChildren();
    const top = el('div', 'tu-person-heading');
    const identity = el('div'); const name = el('h2', '', user.name); name.tabIndex = -1;
    identity.append(name, el('p', '', user.email || user.username || 'Sem credencial de acesso'));
    top.append(identity, badge(user), button('Atualizar', () => void loadDetail(user.id)));
    detail.append(top);
    const grid = el('div', 'tu-card-grid');
    grid.append(card('Conta no TRIBUTO', [
      ['Usuário de login', user.username], ['E-mail de acesso', user.email],
      ['Perfil', user.role === 'admin' ? 'Administrador' : 'Colaborador'], ['ID', user.id],
      ['Cadastro criado em', userDate(user.createdAt, true)], ['Cadastro atualizado em', userDate(user.updatedAt, true)],
      ['Último login registrado', activity.lastLoginAt ? userDate(activity.lastLoginAt, true) : 'Sem registro disponível'],
      ['Sessões não expiradas', activity.activeSessions],
    ]));
    const personal = card('Dados pessoais', [
      ['Nome', p?.firstName], ['Sobrenome', p?.lastName], ['CPF', p?.cpf], ['Nascimento', userDate(p?.birthDate)],
      ['E-mail do cadastro pessoal', p?.email], ['Telefone', p?.phone],
      ['Admissão', userDate(p?.admissionDate || user.admissionDate)],
      ['Possui filhos', p?.hasChildren === true ? 'Sim' : p?.hasChildren === false ? 'Não' : null],
      ['Quantidade de filhos', p?.childrenCount],
    ]);
    if (!p) personal.append(el('p', 'tu-help', 'Dados pessoais ainda não preenchidos.'));
    grid.append(personal, card('Endereço', [['CEP', p?.address?.cep], ['Logradouro', p?.address?.street],
      ['Número', p?.address?.number], ['Bairro', p?.address?.neighborhood]]));
    const protection = card('Segurança do acesso', [
      ['Senha cadastrada', security.password.configured === true ? 'Sim — protegida, não exibível'
        : security.password.configured === false ? 'Não' : 'Não verificado'],
      ['Última alteração de senha', userDate(security.password.changedAt, true)],
      ['2FA do TRIBUTO', securityLabel(security.platformTwoFactor)],
      ['2FA da caixa de e-mail', securityLabel(security.mailboxTwoFactor)],
    ]);
    protection.append(el('p', 'tu-help', 'Esta versão do login não implementa 2FA. A autenticação da caixa de e-mail depende de verificação no provedor.'));
    if (data.canResetPassword) protection.append(resetForm(user));
    else protection.append(el('p', 'tu-help', user.role === 'admin'
      ? 'Administradores alteram a própria senha em Meu Perfil.' : 'A redefinição depende de credenciais de acesso cadastradas.'));
    grid.append(protection);
    const forwarding = card('Encaminhamento de documentos', [
      ['Status no provedor', securityLabel(security.documentForwarding)],
      ['Endereço de destino', security.documentForwarding.destination],
      ['Última verificação', userDate(security.documentForwarding.verifiedAt, true)],
    ]);
    forwarding.append(el('p', 'tu-help', 'O TRIBUTO ainda não consulta as regras de encaminhamento da caixa de e-mail. Configurar SMTP para envio não comprova encaminhamento para o e-mail de documentos.'));
    grid.append(forwarding);
    const grants = card('Setores e permissões'); grants.classList.add('tu-wide');
    grants.append(el('p', 'tu-help', 'Permissões efetivas da conta. Contas inativas não têm acesso, mesmo quando possuem setores configurados.'));
    const effective = Object.entries(data.permissions);
    if (!effective.length) grants.append(el('p', 'tu-help', 'Nenhum setor com acesso efetivo.'));
    for (const [module, level] of effective) {
      const block = el('details', 'tu-grant');
      block.append(el('summary', '', (modules.get(module) || module) + ' · ' + (LEVELS[level] || level)));
      const actions = Object.entries(data.capabilities[module] || {}).filter(([, allowed]) => allowed).map(([action]) => ACTIONS[action] || action);
      block.append(el('p', 'tu-help', actions.join(' · ') || 'Nenhuma ação disponível.'));
      grants.append(block);
    }
    grants.append(fieldList([
      ['Acesso a empresas', user.companyAccessMode === 'all' || user.role === 'admin' ? 'Todas as empresas permitidas pelas restrições de visibilidade' : 'Empresas selecionadas'],
      ['CNPJs selecionados visíveis para você', user.companyCnpjs.join(', ') || 'Nenhum vínculo selecionado visível'],
    ]));
    for (const [resource, settings] of Object.entries(data.resourcePermissions)) {
      grants.append(fieldList([[resource === 'clients' ? 'Cadastro de clientes' : resource === 'dossiers' ? 'Dossiês' : resource,
        Object.entries(settings).filter(([, allowed]) => allowed).map(([key]) => ({ read: 'Consultar', create: 'Criar', edit: 'Editar', delete: 'Excluir' })[key] || key).join(' · ') || 'Sem permissão']]));
    }
    grid.append(grants); detail.append(grid);
  }
  function lockForMutation(value) {
    mutationBusy = value;
    // Prevent a delayed list response from re-enabling navigation while a reset is pending.
    for (const control of [...filters.elements, ...rows.querySelectorAll('button'), ...detail.querySelectorAll('button')]) control.disabled = value;
    previous.disabled = value || page <= 1; next.disabled = value || page >= pages;
  }
  function resetForm(user) {
    const expander = el('details', 'tu-reset'); expander.append(el('summary', '', 'Redefinir senha de acesso'));
    const form = el('form', 'tu-reset-form'); form.autocomplete = 'off';
    form.append(el('p', 'tu-help', 'Informe sua senha de administrador para autorizar. A nova senha substituirá a atual e encerrará as sessões desta pessoa.'));
    const admin = passwordInput('Sua senha de administrador', 'current-password');
    const password = passwordInput('Nova senha (12 a 128 caracteres)', 'new-password');
    const confirmation = passwordInput('Confirmar nova senha', 'new-password');
    const consent = el('label', 'tu-confirm'); const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.required = true;
    consent.append(checkbox, el('span', '', 'Confirmo a redefinição e o encerramento das sessões deste usuário.'));
    const feedback = el('p', 'tu-form-feedback'); feedback.setAttribute('role', 'status');
    const submit = el('button', 'button button-primary', 'Confirmar redefinição'); submit.type = 'submit';
    form.append(admin.wrapper, password.wrapper, confirmation.wrapper, consent, submit, feedback);
    expander.append(form);
    expander.addEventListener('toggle', () => { if (!expander.open) form.reset(); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (disposed || mutationBusy || selectedId !== user.id || !form.reportValidity()) return;
      feedback.textContent = validPasswordReset(password.input.value, confirmation.input.value);
      if (feedback.textContent) return;
      clearTimeout(searchTimer); lockForMutation(true);
      feedback.textContent = 'Processando redefinição…';
      try {
        await timedRequest('/technology/users/' + encodeURIComponent(user.id) + '/reset-password', {
          method: 'POST', body: { adminPassword: admin.input.value, newPassword: password.input.value },
        });
        if (disposed || selectedId !== user.id) return;
        form.reset();
        await loadDetail(user.id);
        if (!disposed && selectedId === user.id) {
          const success = el('p', 'tu-success', 'Senha redefinida. As sessões anteriores foram encerradas.');
          success.setAttribute('role', 'status'); detail.prepend(success);
        }
      } catch (error) {
        if (disposed || selectedId !== user.id) return;
        feedback.textContent = '';
        // Invalid reauthentication is not an expired platform session.
        if (error.status === 401 && error.code !== 'INVALID_CREDENTIALS') onAuthError(error);
        else feedback.textContent = error.message || 'Não foi possível confirmar a alteração. Reabra a ficha antes de tentar novamente.';
      } finally {
        form.reset();
        if (!disposed) lockForMutation(false);
      }
    });
    return expander;
  }
  function changeFilters() {
    if (mutationBusy) return;
    clearTimeout(searchTimer); page = 1; clearSelection(); void loadDirectory();
  }
  filters.addEventListener('submit', event => { event.preventDefault(); changeFilters(); });
  search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(changeFilters, 300); });
  status.addEventListener('change', changeFilters);
  void loadDirectory();
  return () => {
    disposed = true; directorySequence++; sequence++; clearTimeout(searchTimer);
    for (const controller of controllers) controller.abort();
    for (const timer of requestTimers) clearTimeout(timer);
    controllers.clear(); requestTimers.clear();
    for (const input of root.querySelectorAll('input[type="password"]')) input.value = '';
    modules.clear(); selectedId = null; root.replaceChildren();
  };
}
