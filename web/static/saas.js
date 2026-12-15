(() => {
  'use strict';

  const nativeFetch = window.fetch.bind(window);
  const tenantStorageKey = 'asl_tenant_id';
  let selectedTenant = localStorage.getItem(tenantStorageKey) || '';
  let bootstrap = null;

  function currentTenantID() {
    return selectedTenant;
  }

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const parsed = new URL(url, location.href);
    if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/api/admin/') || parsed.pathname.startsWith('/api/admin/saas/platform/')) return nativeFetch(input, init);
    const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined));
    const tenantID = currentTenantID();
    if (tenantID) headers.set('X-Tenant-ID', tenantID);
    return nativeFetch(input, { ...init, headers, credentials: init.credentials || 'same-origin' });
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const isZh = () => document.documentElement.lang.toLowerCase().startsWith('zh');
  const text = (zh, en) => isZh() ? zh : en;
  const content = () => $('#content');

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (!(options.body instanceof FormData) && options.body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await window.fetch(path, { ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      const error = new Error(data.message || data.error || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function toast(message, error = false) {
    const node = document.createElement('div');
    node.className = `toast${error ? ' error' : ''}`;
    node.textContent = message;
    document.body.appendChild(node);
    setTimeout(() => node.remove(), 3000);
  }

  async function loadBootstrap(force = false) {
    if (bootstrap && !force) return bootstrap;
    try {
      bootstrap = await api('/api/admin/saas/bootstrap');
    } catch (err) {
      if (err.status !== 403 || !currentTenantID()) throw err;
      selectedTenant = '';
      localStorage.removeItem(tenantStorageKey);
      bootstrap = await api('/api/admin/saas/bootstrap');
    }
    const selected = String(bootstrap.current_tenant?.id || '');
    if (selected && currentTenantID() !== selected) {
      selectedTenant = selected;
      localStorage.setItem(tenantStorageKey,selected);
    }
    updateWorkspaceSwitcher();
    updateSaaSNav();
    return bootstrap;
  }

  function updateWorkspaceSwitcher() {
    let host = $('#saasWorkspaceSwitcher');
    if (!host) {
      host = document.createElement('label');
      host.id = 'saasWorkspaceSwitcher';
      host.className = 'saas-workspace-switcher';
      host.innerHTML = `<span>${text('工作空间', 'Workspace')}</span><select aria-label="${text('切换工作空间', 'Switch workspace')}"></select>`;
      $('#navigation').prepend(host);
      $('select', host)?.addEventListener('change', async event => {
        switchTenant(event.target.value);
      });
    }
    const select = $('select', host);
    if (!select || !bootstrap) return;
    $('span', host).textContent = text('工作空间', 'Workspace');
    select.setAttribute('aria-label', text('切换工作空间', 'Switch workspace'));
    select.innerHTML = (bootstrap.tenants || []).map(access => {
      const tenant = access.tenant || access.Tenant || access;
      return `<option value="${tenant.id}" ${String(tenant.id) === String(bootstrap.current_tenant?.id) ? 'selected' : ''}>${esc(tenant.name)}</option>`;
    }).join('');
  }

  function updateSaaSNav() {
    if (!bootstrap) return;
    const active = $('.nav.active')?.dataset.view || localStorage.getItem('asl_view');
    $('#saasNavGroup')?.remove();
    const nav = $('.sidebar nav');
    if (!nav) return;
    const group = document.createElement('div');
    group.id = 'saasNavGroup';
    group.className = 'nav-group';
    group.innerHTML = `
      <p class="nav-section-title">${text('工作空间', 'Workspace')}</p>
      <button class="nav" data-saas-view="workspace"><i class="ph-duotone ph-buildings"></i><span>${text('租户与成员', 'Tenant & members')}</span></button>
      <button class="nav" data-saas-view="routing"><i class="ph-duotone ph-git-branch"></i><span>${text('流量路由', 'Traffic routing')}</span></button>
      <button class="nav" data-saas-view="subscription"><i class="ph-duotone ph-credit-card"></i><span>${text('订阅与额度', 'Subscription')}</span></button>
      <button class="nav" data-saas-view="approvals"><i class="ph-duotone ph-seal-check"></i><span>${text('租户审批', 'Tenant approval')}</span></button>
      ${bootstrap.platform_admin ? `<button class="nav" data-saas-view="platform"><i class="ph-duotone ph-shield-check"></i><span>${text('审批中心', 'Review center')}</span></button>` : ''}`;
    if (!canReview()) $('[data-saas-view="approvals"]', group).remove();
    for (const btn of $$('.nav', group)) {
      btn.dataset.view = `saas:${btn.dataset.saasView}`;
      btn.title = btn.textContent.trim();
      btn.setAttribute('aria-label', btn.title);
      btn.classList.toggle('active', active === btn.dataset.view);
    }
    const management = $$('.nav-group', nav).find(item => item.classList.contains('admin-only'));
    if (management) nav.insertBefore(group, management); else nav.appendChild(group);
  }

  const canReview = () => ['owner','admin','reviewer'].includes(bootstrap?.tenant_role);
  const isCurrent = view => $('.nav.active')?.dataset.view === 'saas:' + view;

  function setPage(title, description, view) {
    if (!isCurrent(view)) return;
    $('#pageTitle').textContent = title;
    $('#pageDesc').textContent = description;
    $$('.nav').forEach(item => item.classList.toggle('active', item.dataset.saasView === view));
    const create = $('#createBtn');
    if (create) create.style.display = 'none';
    const menu = $('#createMenu');
    if (menu) menu.style.display = 'none';
  }

  function quotaBar(label, used, limit) {
    const unlimited = Number(limit || 0) === 0;
    const ratio = unlimited ? 0 : Math.min(100, Math.round((Number(used || 0) / Number(limit)) * 100));
    return `<div class="saas-quota-row"><div><strong>${esc(label)}</strong><span>${Number(used || 0).toLocaleString()} / ${unlimited ? '∞' : Number(limit).toLocaleString()}</span></div><div class="saas-meter"><i style="width:${ratio}%"></i></div></div>`;
  }

  async function renderWorkspace() {
    const data = await loadBootstrap(true);
    setPage(text('租户与成员', 'Tenant & members'), text('切换工作空间、维护成员及租户角色。', 'Switch workspaces and manage tenant roles.'), 'workspace');
    let members = [];
    if (['owner', 'admin'].includes(data.tenant_role)) {
      members = (await api(`/api/admin/saas/tenants/${data.current_tenant.id}/members`)).data || [];
    }
    if (!isCurrent('workspace')) return;
    content().innerHTML = `<section class="saas-page">
      <div class="saas-grid two">
        <article class="card saas-card"><div class="saas-card-head"><div><small>${text('当前工作空间', 'Current workspace')}</small><h2>${esc(data.current_tenant.name)}</h2></div><span class="type-pill">${roleName(data.tenant_role)}</span></div><dl class="saas-definition"><div><dt>Slug</dt><dd>${esc(data.current_tenant.slug)}</dd></div><div><dt>${text('类型', 'Kind')}</dt><dd>${data.current_tenant.kind === 'personal' ? text('个人','Personal') : text('组织','Organization')}</dd></div><div><dt>${text('状态', 'Status')}</dt><dd>${statusText(data.current_tenant.status)}</dd></div></dl></article>
        <article class="card saas-card"><div class="saas-card-head"><div><small>${text('可访问工作空间', 'Accessible workspaces')}</small><h2>${(data.tenants || []).length}</h2></div><button class="primary" id="saasCreateTenant">${text('新建工作空间', 'New workspace')}</button></div><div class="saas-tenant-list">${(data.tenants || []).map(access => { const t = access.tenant; return `<button data-switch-tenant="${t.id}" class="saas-tenant-item ${t.id === data.current_tenant.id ? 'active' : ''}"><strong>${esc(t.name)}</strong><span>${roleName(access.role)}</span></button>`; }).join('')}</div></article>
      </div>
      <article class="card saas-card"><div class="saas-card-head"><div><small>${text('成员权限', 'Member permissions')}</small><h2>${text('租户成员', 'Tenant members')}</h2></div>${['owner', 'admin'].includes(data.tenant_role) ? `<button class="primary" id="saasAddMember">${text('添加成员', 'Add member')}</button>` : ''}</div>
      ${members.length ? `<div class="saas-table-wrap"><table><thead><tr><th>${text('账户', 'Account')}</th><th>${text('角色', 'Role')}</th><th>${text('状态', 'Status')}</th><th>${text('操作', 'Actions')}</th></tr></thead><tbody>${members.map(m => `<tr><td><strong>${esc(m.name || '-')}</strong><small>${esc(m.email || `#${m.account_id}`)}</small></td><td><span class="type-pill">${roleName(m.role)}</span></td><td>${statusText(m.status)}</td><td><button class="ghost" data-edit-member="${m.account_id}" data-member-role="${esc(m.role)}" data-member-status="${esc(m.status)}">${text('编辑', 'Edit')}</button><button class="ghost danger" data-remove-member="${m.account_id}">${text('移除', 'Remove')}</button></td></tr>`).join('')}</tbody></table></div>` : `<div class="empty">${text('当前角色无成员管理权限。', 'Your role cannot manage members.')}</div>`}
      </article>
    </section>`;

    labelTables();
    $('#saasCreateTenant')?.addEventListener('click', createTenant);
    $('#saasAddMember')?.addEventListener('click', addMember);
    $$('[data-switch-tenant]').forEach(button => button.addEventListener('click', () => switchTenant(button.dataset.switchTenant)));
    $$('[data-edit-member]').forEach(button => button.addEventListener('click', () => editMember(button.dataset.editMember, button.dataset.memberRole, button.dataset.memberStatus)));
    $$('[data-remove-member]').forEach(button => button.addEventListener('click', () => removeMember(button.dataset.removeMember)));
  }

  function createTenant() {
    formDialog(text('新建工作空间','New workspace'),`<label class="field">${text('名称','Name')}<input name="name" required maxlength="100"></label>`,text('创建','Create'),async form=>{
      const result = await api('/api/admin/saas/tenants', { method:'POST', body:JSON.stringify({name:form.get('name').trim()}) });
      await switchTenant(result.data.id);
    });
  }

  async function switchTenant(id) {
    localStorage.setItem(tenantStorageKey, String(id));
    location.reload();
  }

  const roleName = role => ({owner:text('所有者','Owner'),admin:text('管理员','Admin'),reviewer:text('审核员','Reviewer'),member:text('成员','Member'),analyst:text('分析员','Analyst')})[role] || esc(role);
  function addMember() { editMember(null, 'member', 'active'); }

  function editMember(id, role, status) {
    const roles=['admin','reviewer','member','analyst'];
    if(bootstrap.tenant_role==='owner' || role==='owner') roles.unshift('owner');
    const path=`/api/admin/saas/tenants/${bootstrap.current_tenant.id}/members`;
    formDialog(id?text('编辑成员','Edit member'):text('添加成员','Add member'),
      `${id?'':`<label class="field">${text('账户邮箱','Account email')}<input name="email" type="email" required></label>`}
       <label class="field">${text('角色','Role')}<select name="role">${roles.map(r=>`<option value="${r}" ${r===role?'selected':''}>${roleName(r)}</option>`).join('')}</select></label>
       <label class="field">${text('状态','Status')}<select name="status">${['active','disabled'].map(s=>`<option value="${s}" ${s===status?'selected':''}>${statusText(s)}</option>`).join('')}</select></label>`,
      text('保存','Save'),async form=>{
        await api(id?path+'/'+id:path,{method:id?'PUT':'POST',body:JSON.stringify(Object.fromEntries(form))});
        await renderWorkspace();
      });
  }

  function removeMember(id) {
    formDialog(text('移除成员','Remove member'),text('移除后，该成员将失去此工作空间的访问权限。','This member will lose access to this workspace.'),text('移除','Remove'),async()=>{
      await api(`/api/admin/saas/tenants/${bootstrap.current_tenant.id}/members/${id}`, {method:'DELETE'});
      await renderWorkspace();
    });
  }

  const money = (amount,currency) => new Intl.NumberFormat(isZh() ? 'zh-CN' : 'en-US', {
    style:'currency', currency: currency || 'CNY', minimumFractionDigits:0, maximumFractionDigits:2
  }).format(amount / 100);
  const term = () => text('30 天 · 不自动续费','30 days · No auto-renewal');
  const methodName = key => ({stripe:'Stripe',wechat:text('微信支付','WeChat Pay')})[key];

  function formDialog(title,markup,submitLabel,onSubmit) {
    const dialog=openReviewDialog(title);
    dialog.classList.add('compact-dialog');
    const body=$('.saas-review-body',dialog);
    body.innerHTML=`<form class="compact-form">${markup}
      <p class="saas-review-error" role="alert" hidden></p>
      <div class="saas-review-buttons"><button type="button" class="ghost" data-review-close>${text('取消','Cancel')}</button>
      <button type="submit" class="primary">${submitLabel}</button></div></form>`;
    $('form',body).onsubmit=async event=>{
      event.preventDefault();
      if(dialog.dataset.busy==='true') return;
      const form=event.currentTarget;
      dialog.dataset.busy='true';
      $('button[type=submit]',form).disabled=true;
      try {
        await onSubmit(new FormData(form));
        dialog.close();
      } catch (error) {
        const warning=$('.saas-review-error',form);
        warning.textContent=error.message;
        warning.hidden=false;
      } finally {
        dialog.dataset.busy='false';
        $('button[type=submit]',form).disabled=false;
      }
    };
    $('input,textarea,select',body)?.focus();
  }

  function requestPlan(p,current) {
    const warning=current.current_period_end && p.id !== current.plan_id
      ? text('变更生效后将替换当前套餐，剩余天数不结转。','Changing plans replaces the current term. Unused days do not carry over.') : '';
    formDialog(text('确认套餐申请','Request plan'),
      `<div class="bill-summary"><strong>${esc(p.name)} · ${money(p.price_monthly_cents,p.currency)}</strong>
      <span>${p.price_monthly_cents ? text('审批通过后付款 · ','Pay after approval · ')+term() : text('审批通过后立即生效','Effective on approval')}</span></div>
      ${warning ? `<p>${warning}</p>` : ''}
      <label class="field">${text('申请说明（可选）','Note (optional)')}<textarea name="note" rows="3" maxlength="1000"></textarea></label>`,
      text('提交申请','Submit'), async form=>{
        await api('/api/admin/saas/subscription/requests',{ method:'POST', body:JSON.stringify({plan_id:p.id,note:form.get('note').trim()}) });
        toast(text('已提交审批','Request submitted'));
        await renderSubscription();
      });
  }

  function editPrice(plan) {
    const price = plan.price_monthly_cents;
    formDialog(text('调整套餐价格','Edit price'),
      `<div class="bill-summary"><strong>${esc(plan.name)} · ${priceText(plan)}</strong>
      <span>${text('新价格仅适用于之后提交的申请。','Only new requests will use this price.')}</span></div>
      <label class="field">${text('每 30 天价格（元）','Price per 30 days (CNY)')}
        <input type="number" name="price" required min="0.01" step="0.01" max="999999.99" inputmode="decimal" value="${(price/100).toFixed(2)}">
      </label>`,
      text('保存价格','Save price'), async form => {
        const cents = Math.round(Number(form.get('price')) * 100);
        if (cents === price) return;
        await api(platformPath+'/plans/'+plan.id, {method:'PATCH', body:JSON.stringify({previous_cents:price,price_cents:cents})});
        toast(text('价格已更新','Price updated'));
        await renderSubscription();
      });
  }

  const checkout = payload => api('/api/admin/saas/subscription/checkout',{method:'POST',body:JSON.stringify(payload)});
  async function pay(request,method) {
    const box=$('#paymentActions');
    const error=$('#paymentError');
    error.hidden=true;
    $$('button',box).forEach(b=>b.disabled=true);
    try{
      const result=await checkout({request_id:request.id,method,mobile:matchMedia('(pointer:coarse)').matches});
      if(!box.isConnected) return;
      if(result.url && safeURL(result.url)) { location.assign(result.url); return; }
      if(!result.qr) throw new Error(text('支付信息不完整','Incomplete payment details'));
      const dialog=openReviewDialog(methodName(result.method));
      dialog.classList.add('compact-dialog');
      $('.saas-review-body',dialog).innerHTML=`<div class="scan-pay"><h3>${esc(request.to_plan)} · ${money(result.amount,result.currency)}</h3>
        <img src="${esc(result.qr)}" alt="${text('支付二维码','Payment QR code')}">
        <span>${text('等待支付','Awaiting payment')} · ${text('有效至','Valid until')} ${dateText(result.expires_at)}</span></div>`;
      dialog.addEventListener('close',()=>{ if(isCurrent('subscription')) renderSubscription().catch(e=>toast(e.message,true)); });
      watchPayment(request.id,dialog);
    }catch(err){
      error.textContent=err.message;
      error.hidden=false;
    } finally { $$('button',box).forEach(b=>b.disabled=false); }
  }

  function watchPayment(id,dialog) {
    const screen=$('#paymentActions');
    const pollID=String(Date.now());
    screen.dataset.poll=pollID;
    async function poll() {
      if(screen.dataset.poll!==pollID) return;
      if(!screen?.isConnected || (dialog && !dialog.open)) return;
      try {
        const result=await api('/api/admin/saas/subscription/requests');
        if(screen.dataset.poll!==pollID || !screen.isConnected || (dialog && !dialog.open)) return;
        const status=result.data.find(row=>row.id===id)?.status;
        if(status!=='awaiting_payment' || !result.checkout || new Date(result.checkout.expires_at)<=new Date() && result.checkout.status!=='processing') {
          if(status==='approved') toast(text('支付已确认，套餐已生效','Payment confirmed. Plan active.'));
          if(dialog) dialog.close(); else await renderSubscription();
          return;
        }
        setTimeout(poll,4000);
      } catch(err) { toast(err.message,true); }
    }
    setTimeout(poll,3000);
  }

  function paymentActions(request,result) {
    const {checkout:order,methods}=result;
    const waiting=request.status==='awaiting_payment';
    const active=order && (order.status==='processing' || new Date(order.expires_at)>new Date());
    const available=methods.filter(m=>methodName(m) && (!active || m===order.method));
    const busy=active && order.status!=='open';
    const hint=busy ? text('正在确认支付','Confirming payment') : active ? text('订单有效至 ','Checkout expires ')+dateText(order.expires_at) : '';
    return `<div class="payment-actions" id="paymentActions"><div>
      <strong>${esc(request.to_plan)} · ${money(request.amount,request.currency)}</strong>
      <span class="phase ${request.status}">${statusText(request.status)}</span>
      <small>${hint || (waiting ? term() : text('已提交平台审批','Submitted for review'))}</small></div>
      <div class="pay-methods">${waiting && !busy ? available.map(m=>`<button class="ghost" data-method="${m}"><i class="ph-duotone ph-${m==='stripe'?'credit-card':'wallet'}"></i>${active ? text('继续支付 · ','Resume · ') : ''}${methodName(m)}</button>`).join('') || `<span>${text('支付渠道尚未配置','Payments not configured')}</span>` : ''}
      ${active ? '' : `<button class="quiet-button" id="withdraw">${text('撤回申请','Withdraw')}</button>`}</div>
      <p id="paymentError" class="saas-review-error" hidden></p></div>`;
  }

  async function renderSubscription() {
    const [data, plans, result]=await Promise.all([loadBootstrap(true),api('/api/admin/saas/plans'),api('/api/admin/saas/subscription/requests')]);
    if(!isCurrent('subscription')) return;
    const quota=data.quota, plan=quota.plan, sub=quota.subscription;
    const open=result.data.find(r=>['pending','awaiting_payment'].includes(r.status));
    const manager=['owner','admin'].includes(data.tenant_role);
    const limits=[
      ['max_short_links',text('短链','Short links'),quota.short_links_used],
      ['max_live_qrs',text('活码','Live QR'),quota.live_qrs_used],
      ['max_members',text('成员','Members'),quota.members_used],
      ['monthly_visits',text('月访问量','Monthly visits'),quota.monthly_visits_used],
      ['max_targets_per_link',text('每条短链目标数','Targets per link')]
    ];
    setPage(text('订阅与额度','Subscription & usage'),'','subscription');
    content().innerHTML=`<section class="billing">
      <div class="usage-band"><div><small>${text('当前套餐','Current plan')}</small><h2>${esc(plan.name)}</h2>${sub.current_period_end ? `<small>${text('到期','Expires')} ${dateText(sub.current_period_end)}</small>` : ''}</div>
        ${limits.slice(0,4).map(([key,label,used])=>quotaBar(label,used,plan[key])).join('')}</div>
      ${open && manager ? paymentActions(open,result) : ''}
      <header><h2>${text('套餐对比','Compare plans')}</h2><span>${term()}</span></header>
      <div class="plan-grid">${plans.data.map(p=>{
        const selected=p.id===plan.id;
        const renew=selected && sub.current_period_end && p.price_monthly_cents>0;
        const label=renew ? text('续费申请','Renew') : selected ? text('当前套餐','Current plan') : text('申请变更','Request change');
        return `<article class="plan ${selected?'selected':''}"><h3>${esc(p.name)}${selected?'<i class="ph-duotone ph-check-circle"></i>':''}
            ${data.platform_admin && p.code!=='free' ? `<button type="button" class="price-edit" data-price="${p.id}" aria-label="${text('调整价格','Edit price')} · ${esc(p.name)}" title="${text('调整价格','Edit price')}"><i class="ph ph-pencil-simple"></i></button>`:''}</h3>
          <strong>${money(p.price_monthly_cents,p.currency)}</strong>
          <dl>${limits.map(([key,label])=>`<div><dt>${label}</dt><dd>${limitText(p[key])}</dd></div>`).join('')}</dl>
          ${manager ? `<button class="${!selected && !open ? 'primary':'ghost'}" data-request-plan="${p.id}" ${open || selected && !renew ? 'disabled':''}>${label}</button>`:''}</article>`;
      }).join('')}</div>
      <header><h2>${text('申请记录','Requests')}</h2></header>
      <div class="inbox-list">${result.data.map(r=>`<div class="bill-row"><strong>${esc(r.from_plan)} → ${esc(r.to_plan)}</strong>
        <span>${money(r.amount,r.currency)}</span><span class="phase ${r.status}">${statusText(r.status)}</span><time>${dateText(r.created_at)}</time>
        ${r.review_note || r.note ? `<small>${esc(r.review_note || r.note)}</small>` : ''}</div>`).join('') || `<div class="queue-empty">${text('暂无变更','No requests')}</div>`}</div>
    </section>`;
    $$('[data-price]').forEach(btn=>btn.onclick=()=>editPrice(plans.data.find(p=>String(p.id)===btn.dataset.price)));
    $$('[data-request-plan]').forEach(btn=>btn.onclick=()=>requestPlan(plans.data.find(p=>String(p.id)===btn.dataset.requestPlan),sub));
    $$('[data-method]').forEach(btn=>btn.onclick=()=>pay(open,btn.dataset.method));
    $('#withdraw')?.addEventListener('click',()=>formDialog(text('撤回申请','Withdraw request'),`<strong>${esc(open.to_plan)} · ${money(open.amount,open.currency)}</strong>`,text('确认撤回','Withdraw'),async()=>{
      await checkout({request_id:open.id,cancel:true});
      await renderSubscription();
    }));
    if(manager && open && result.checkout && (result.checkout.status==='processing' || new Date(result.checkout.expires_at)>new Date())) watchPayment(open.id);
  }

  async function renderRouting() {
    await loadBootstrap(true);
    setPage(text('流量路由', 'Traffic routing'), text('一个稳定短码对应多个目标，支持轮询、随机、权重、最少使用和 IP Hash。', 'Route one stable code across multiple destinations.'), 'routing');
    const result = await api('/api/admin/short-links?limit=200');
    const items = result.data || [];
    if (!isCurrent('routing')) return;
    content().innerHTML = `<section class="saas-page"><article class="card saas-card"><div class="saas-card-head"><div><small>${text('多目标短链', 'Multi-target links')}</small><h2>${items.length}</h2></div></div><div class="saas-table-wrap"><table><thead><tr><th>${text('短码', 'Code')}</th><th>${text('标题', 'Title')}</th><th>${text('策略', 'Strategy')}</th><th>${text('审批', 'Approval')}</th><th>${text('操作', 'Actions')}</th></tr></thead><tbody>${items.map(item => `<tr><td><code>${esc(item.code)}</code></td><td>${esc(item.title || '-')}</td><td><span class="type-pill">${strategyText(item.routing_strategy || 'single')}</span></td><td>${statusText(item.approval_status)}</td><td><button class="primary" data-manage-targets="${item.id}">${text('管理目标池', 'Manage targets')}</button></td></tr>`).join('') || `<tr><td colspan="5">${text('暂无短链', 'No short links')}</td></tr>`}</tbody></table></div></article></section>`;
    labelTables();
    $$('[data-manage-targets]').forEach(button => button.addEventListener('click', () => openTargets(Number(button.dataset.manageTargets))));
  }

  function labelTables() {
    for (const table of $$('.saas-page table')) {
      const columns = $$('th',table).map(th => th.textContent);
      for (const row of $$('tbody tr',table)) {
        $$('td',row).forEach((td,i) => { td.dataset.label = columns[i]; });
      }
    }
  }

  function targetRow(item = {}) {
    return `<div class="saas-target-row" data-target-id="${Number(item.id || 0)}"><input data-field="name" placeholder="${text('名称', 'Name')}" value="${esc(item.name || '')}"><input data-field="url" type="url" placeholder="https://..." value="${esc(item.target_url || '')}"><select data-field="status"><option value="active" ${item.status !== 'disabled' ? 'selected' : ''}>${statusText('active')}</option><option value="disabled" ${item.status === 'disabled' ? 'selected' : ''}>${statusText('disabled')}</option></select><input data-field="weight" type="number" min="1" max="10000" value="${Number(item.weight || 1)}"><input data-field="max" type="number" min="0" value="${Number(item.max_hits || 0)}"><select data-field="health"><option value="unknown" ${item.health_status === 'unknown' || !item.health_status ? 'selected' : ''}>unknown</option><option value="healthy" ${item.health_status === 'healthy' ? 'selected' : ''}>healthy</option><option value="unhealthy" ${item.health_status === 'unhealthy' ? 'selected' : ''}>unhealthy</option></select><button class="ghost danger" data-remove-target title="${text('移除目标','Remove target')}" aria-label="${text('移除目标','Remove target')}"><i class="ph ph-trash"></i></button></div>`;
  }

  async function openTargets(id) {
    try {
      const result = await api(`/api/admin/short-links/${id}/targets`);
      const modal = $('#modal');
      $('#modalTitle').textContent = text('短链目标池', 'Short-link target pool');
      $('#modalBody').innerHTML = `<div class="saas-target-editor"><label class="field"><span>${text('路由策略', 'Routing strategy')}</span><select id="saasRoutingStrategy"><option value="single">${strategyText('single')}</option><option value="round_robin">${strategyText('round_robin')}</option><option value="random">${strategyText('random')}</option><option value="weighted_random">${strategyText('weighted_random')}</option><option value="least_used">${strategyText('least_used')}</option><option value="ip_hash">${strategyText('ip_hash')}</option></select></label><div class="saas-target-head"><span>${text('名称', 'Name')}</span><span>URL</span><span>${text('状态', 'Status')}</span><span>${text('权重', 'Weight')}</span><span>${text('上限', 'Limit')}</span><span>${text('健康', 'Health')}</span><span></span></div><div id="saasTargetRows">${(result.data || []).map(targetRow).join('')}</div><div class="form-actions"><button class="ghost" id="saasAddTarget">${text('添加目标', 'Add target')}</button><button class="primary" id="saasSaveTargets">${text('保存并重新送审', 'Save & resubmit')}</button></div></div>`;
      $('#saasRoutingStrategy').value = result.routing_strategy || 'single';
      modal.hidden = false;
      modal.querySelector('.modal-card')?.classList.add('wide');
      const labelTargets = () => {
        const labels = $$('.saas-target-head span').map(el => el.textContent);
        for (const row of $$('.saas-target-row')) {
          $$('[data-field]',row).forEach((field,i)=>{
            if(field.parentElement.tagName==='LABEL') return;
            const label = document.createElement('label');
            label.textContent = labels[i];
            field.before(label);
            label.append(field);
          });
        }
      };
      labelTargets();
      $('#saasAddTarget').onclick = () => {
        $('#saasTargetRows').insertAdjacentHTML('beforeend', targetRow());
        labelTargets();
      };
      $('#saasTargetRows').onclick = event => event.target.closest('[data-remove-target]')?.closest('.saas-target-row')?.remove();
      $('#saasSaveTargets').onclick = async () => {
        const targets = $$('.saas-target-row').map((row, index) => ({ id: Number(row.dataset.targetId || 0), name: $('[data-field="name"]', row).value.trim(), target_url: $('[data-field="url"]', row).value.trim(), status: $('[data-field="status"]', row).value, weight: Number($('[data-field="weight"]', row).value || 1), max_hits: Number($('[data-field="max"]', row).value || 0), health_status: $('[data-field="health"]', row).value, sort_order: (index + 1) * 10 }));
        try {
          await api(`/api/admin/short-links/${id}/targets`, { method: 'PUT', body: JSON.stringify({ routing_strategy: $('#saasRoutingStrategy').value, targets }) });
        } catch(err) { toast(err.message,true); return; }
        modal.hidden = true;
        toast(text('目标池已保存，内容已回到租户待审状态', 'Targets saved and resubmitted'));
        await renderRouting();
      };
    } catch (err) { toast(err.message, true); }
  }

  const resourceLabel = type => ({ short_link: text('短链', 'Short link'), live_qr: text('活码', 'Live QR'), live_qr_item: text('二维码项', 'QR item') }[type] || type);
  const dateText = value => value && !Number.isNaN(new Date(value).getTime()) ? esc(new Date(value).toLocaleString(isZh() ? 'zh-CN' : 'en-US')) : '-';
  const limitText = value => Number(value || 0) === 0 ? text('不限', 'Unlimited') : Number(value).toLocaleString();
  const accountText = account => account ? esc([account.name, account.email].filter(Boolean).join(' · ') || `#${account.id}`) : '-';
  const statusText = value => ({ tenant_pending: text('待初审', 'Tenant review'), platform_pending: text('待终审', 'Final review'), tenant_rejected: text('初审驳回', 'Tenant rejected'), platform_rejected: text('终审驳回', 'Final rejected'), pending: text('待审批', 'Pending'), awaiting_payment: text('待支付', 'Awaiting payment'), cancelled: text('已撤回', 'Withdrawn'), approved: text('已通过', 'Approved'), rejected: text('已驳回', 'Rejected'), active: text('启用', 'Active'), disabled: text('停用', 'Disabled') }[value] || esc(value || '-'));
  const strategyText = value => ({ single: text('单一目标', 'Single destination'), round_robin: text('顺序轮换', 'Round robin'), random: text('随机轮换', 'Random'), weighted_random: text('按权重随机', 'Weighted random'), least_used: text('最少访问优先', 'Least used'), ip_hash: text('按 IP 固定', 'IP hash') }[value] || esc(value || '-'));

  function safeURL(value) {
    if (!value) return '';
    try {
      const url = new URL(value, location.origin);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  function urlHTML(value) {
    const url = safeURL(value);
    return url ? `<a class="saas-review-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(value)}<i class="ph ph-arrow-up-right" aria-hidden="true"></i></a>` : esc(value || '-');
  }

  const definitionHTML = rows => `<dl class="saas-review-facts">${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
  const reviewSection = (title, body) => `<section class="saas-review-block"><h3>${title}</h3>${body}</section>`;

  function openReviewDialog(title) {
    $('.saas-review-dialog')?.close();
    const dialog = document.createElement('dialog');
    dialog.className = 'saas-review-dialog';
    dialog.setAttribute('aria-labelledby', 'saasReviewTitle');
    dialog.innerHTML = `<header class="saas-review-header"><h2 id="saasReviewTitle">${title}</h2><button class="icon" type="button" data-review-close aria-label="${text('关闭', 'Close')}" title="${text('关闭', 'Close')}"><i class="ph ph-x" aria-hidden="true"></i></button></header><div class="saas-review-body" aria-live="polite">${text('正在加载详情…', 'Loading details…')}</div>`;
    const previousFocus = document.activeElement;
    const previousOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    dialog.addEventListener('close', () => { document.documentElement.style.overflow = previousOverflow; dialog.remove(); previousFocus?.focus(); });
    dialog.addEventListener('cancel', event => { if (dialog.dataset.busy === 'true') event.preventDefault(); });
    dialog.addEventListener('click', event => { if (event.target.closest('[data-review-close]') && dialog.dataset.busy !== 'true') dialog.close(); });
    document.body.appendChild(dialog);
    dialog.showModal();
    return dialog;
  }

  function reviewFooter(canReview, approveLabel, includeItems = '') {
    if (!canReview) return `<footer class="saas-review-footer"><p>${text('该申请已处理或已进入其他审核阶段。', 'This request has been processed or moved to another review stage.')}</p><button class="ghost" data-review-close>${text('关闭', 'Close')}</button></footer>`;
    return `<footer class="saas-review-footer">${includeItems}<label class="field"><span>${text('审批意见', 'Review note')}</span><textarea id="saasReviewNote" rows="2" maxlength="2000" placeholder="${text('通过时可选，驳回时请说明原因', 'Optional for approval; required for rejection')}"></textarea></label><p class="saas-review-error" role="alert" hidden></p><div class="saas-review-buttons"><button class="ghost" data-review-close>${text('取消', 'Cancel')}</button><button class="ghost danger icon-label-button" data-review-decision="reject"><i class="ph ph-x" aria-hidden="true"></i>${text('驳回', 'Reject')}</button><button class="primary icon-label-button" data-review-decision="approve"><i class="ph ph-check" aria-hidden="true"></i>${approveLabel}</button></div></footer>`;
  }

  function bindReviewDecision(dialog, endpoint, payload, refresh) {
    $$('[data-review-decision]', dialog).forEach(button => button.addEventListener('click', async () => {
      if (dialog.dataset.busy === 'true') return;
      const noteInput = $('#saasReviewNote', dialog);
      const note = noteInput.value.trim();
      noteInput.setCustomValidity(button.dataset.reviewDecision === 'reject' && !note ? text('请填写驳回原因', 'Enter a reason for rejection') : '');
      if (!noteInput.reportValidity()) return;
      dialog.dataset.busy = 'true';
      $$('button, textarea, input', dialog).forEach(control => { control.disabled = true; });
      const errorNode = $('.saas-review-error', dialog);
      errorNode.hidden = true;
      try {
        const includeCheckbox = $('#saasIncludeItems', dialog);
        const decision = { ...payload, action: button.dataset.reviewDecision, note, ...(includeCheckbox ? { include_items: includeCheckbox.checked } : {}) };
        await api(endpoint, { method: 'POST', body: JSON.stringify(decision) });
      } catch (err) {
        errorNode.textContent = err.status === 409 ? text('内容或审批状态已变更，请关闭后重新查看详情。', 'Content or review status changed. Close and reopen the details.') : err.message;
        errorNode.hidden = false;
        return;
      } finally {
        dialog.dataset.busy = 'false';
        $$('button, textarea, input', dialog).forEach(control => { control.disabled = false; });
      }
      const closed = new Promise(resolve => dialog.addEventListener('close', resolve, {once:true}));
      dialog.close();
      await closed;
      toast(text('审批已完成', 'Review completed'));
      try { await refresh(button.dataset.reviewDecision); } catch (err) { toast(err.message, true); }
    }));
    $('#saasReviewNote', dialog)?.addEventListener('input', event => event.target.setCustomValidity(''));
  }

  function qrItemHTML(item) {
    const imageURL = safeURL(item.qr_image_url);
    return `<article class="saas-review-qr-item"><figure>${imageURL ? `<a href="${esc(imageURL)}" target="_blank" rel="noopener noreferrer" title="${text('查看原图', 'View original image')}"><img src="${esc(imageURL)}" alt="${esc(item.title || text('待审二维码', 'QR under review'))}" loading="lazy" referrerpolicy="no-referrer"></a>` : `<p>${text('未提供二维码图片', 'No QR image')}</p>`}<figcaption>${imageURL ? `<a class="saas-review-link" href="${esc(imageURL)}" target="_blank" rel="noopener noreferrer">${text('查看原图', 'View original image')}<i class="ph ph-arrow-up-right" aria-hidden="true"></i></a>` : '-'}</figcaption></figure><div><h4>${esc(item.title || `#${item.id}`)}</h4>${definitionHTML([
      [text('审核状态', 'Review status'), statusText(item.approval_status)],
      [text('启用状态', 'Availability'), statusText(item.status)],
      [text('目标链接', 'Target URL'), urlHTML(item.target_url)],
      [text('开始时间', 'Starts'), dateText(item.starts_at)],
      [text('到期时间', 'Expires'), dateText(item.expires_at)],
      [text('展示上限 / 已展示', 'View limit / used'), `${limitText(item.max_views)} / ${Number(item.view_count || 0).toLocaleString()}`],
      [text('排序 / 权重', 'Order / weight'), `${Number(item.sort_order)} / ${Number(item.weight)}`],
    ])}</div></article>`;
  }

  function contentDetailsHTML(detail) {
    const resource = detail.resource;
    if (detail.resource_type === 'live_qr_item') return reviewSection(text('二维码内容', 'QR content'), qrItemHTML(resource)) + reviewSection(text('所属活码', 'Parent live QR'), definitionHTML([[text('标题', 'Title'), esc(detail.parent.title || detail.parent.code)], [text('公开入口', 'Public entry'), urlHTML(`/q/${encodeURIComponent(detail.parent.code)}`)], [text('审核状态', 'Review status'), statusText(detail.parent.approval_status)]]));
    if (detail.resource_type === 'short_link') {
      const targets = resource.targets || [];
      return reviewSection(text('短链内容', 'Short-link content'), definitionHTML([
        [text('公开入口', 'Public entry'), urlHTML(`/s/${encodeURIComponent(resource.code)}`)],
        [text('原链接', 'Original URL'), urlHTML(resource.target_url)],
        [text('路由策略', 'Routing strategy'), strategyText(resource.routing_strategy)],
        [text('跳转方式', 'Redirect'), String(Number(resource.redirect_type))],
        [text('开始时间', 'Starts'), dateText(resource.starts_at)], [text('到期时间', 'Expires'), dateText(resource.expires_at)],
        [text('访问上限 / 已访问', 'Visit limit / used'), `${limitText(resource.max_visits)} / ${Number(resource.visit_count || 0).toLocaleString()}`],
        [text('备用链接', 'Fallback URL'), urlHTML(resource.fallback_url)], [text('备注', 'Remark'), esc(resource.remark || '-')],
      ])) + reviewSection(`${text('目标池', 'Target pool')} · ${targets.length}`, targets.length ? `<div class="saas-review-targets">${targets.map(target => `<article><h4>${esc(target.name || `#${target.id}`)}</h4>${definitionHTML([[text('目标链接', 'Target URL'), urlHTML(target.target_url)], [text('状态 / 健康', 'Status / health'), `${statusText(target.status)} / ${esc(target.health_status)}`], [text('排序 / 权重', 'Order / weight'), `${Number(target.sort_order)} / ${Number(target.weight)}`], [text('开始时间', 'Starts'), dateText(target.starts_at)], [text('到期时间', 'Expires'), dateText(target.expires_at)], [text('访问上限 / 已访问', 'Hit limit / used'), `${limitText(target.max_hits)} / ${Number(target.hit_count || 0).toLocaleString()}`]])}</article>`).join('')}</div>` : `<p class="muted">${text('未配置目标池，使用原链接。', 'No target pool; the original URL is used.')}</p>`);
    }
    return reviewSection(`${text('二维码池', 'QR pool')} · ${(resource.items || []).length}`, (resource.items || []).map(qrItemHTML).join('') || `<p class="muted">${text('暂无二维码项', 'No QR items')}</p>`) + reviewSection(text('活码内容', 'Live QR content'), definitionHTML([
      [text('公开入口', 'Public entry'), urlHTML(`/q/${encodeURIComponent(resource.code)}`)],
      [text('描述', 'Description'), esc(resource.description || '-')], [text('轮换策略', 'Rotation strategy'), strategyText(resource.rotation_strategy)],
      [text('引导标题', 'Guide title'), esc(resource.guide_title || '-')], [text('引导文案', 'Guide text'), esc(resource.guide_text || '-')],
      [text('备用链接', 'Fallback URL'), urlHTML(resource.fallback_url)],
    ]));
  }

  function reviewHistoryHTML(events) {
    return reviewSection(text('审核记录', 'Review history'), events.length ? `<ol class="saas-review-history">${events.map(event => `<li><div><strong>${event.stage === 'tenant' ? text('租户初审', 'Tenant review') : text('平台终审', 'Platform review')} · ${event.action === 'approve' ? text('通过', 'Approved') : text('驳回', 'Rejected')}</strong><span>v${event.content_version} · ${esc(event.actor_name || `#${event.actor_account_id}`)} · ${dateText(event.created_at)}</span></div><p>${esc(event.note || text('未填写意见', 'No review note'))}</p></li>`).join('')}</ol>` : `<p class="muted">${text('暂无审核记录', 'No review history')}</p>`);
  }

  async function openContentReview(type, id, platform, refresh) {
    const dialog = openReviewDialog(text('内容审批详情', 'Content review details'));
    const endpoint = `${platform ? '/api/admin/saas/platform/reviews' : '/api/admin/saas/reviews'}/${type}/${id}`;
    try {
      const detail = (await api(endpoint)).data;
      if (!dialog.open) return;
      const resource = detail.resource;
      const initial = resource.approval_status === 'tenant_pending';
      const eligibleStates = initial || !platform ? ['tenant_pending'] : ['platform_pending'];
      const eligibleItems = (resource.items || []).filter(item => eligibleStates.includes(item.approval_status));
      const includeItems = type === 'live_qr' && eligibleItems.length ? `<label class="saas-review-checkbox"><input id="saasIncludeItems" type="checkbox" checked><span>${text('同时审核本阶段的二维码项', 'Also review QR items at this stage')} (${eligibleItems.length})</span></label>` : '';
      $('.saas-review-body', dialog).innerHTML = `<div class="saas-review-summary"><span class="type-pill">${resourceLabel(type)} · v${detail.content_version}</span><h3>${esc(resource.title || resource.code || `#${resource.id}`)}</h3><span>${statusText(resource.approval_status)}</span><p>${esc(detail.tenant.name)} · ${accountText(detail.owner)}</p></div>${contentDetailsHTML(detail)}${reviewSection(text('提交信息', 'Submission'), definitionHTML([[text('租户', 'Tenant'), `${esc(detail.tenant.name)} · ${esc(detail.tenant.slug)}`], [text('内容所有者', 'Content owner'), accountText(detail.owner)], [text('创建时间', 'Created'), dateText(resource.created_at)], [text('最近修改', 'Last updated'), dateText(resource.updated_at)], [text('启用状态', 'Availability'), statusText(resource.status)]]))}${reviewHistoryHTML(detail.events || [])}`;
      dialog.insertAdjacentHTML('beforeend', reviewFooter(eligibleStates.includes(resource.approval_status), initial ? (platform ? text('初审通过，继续终审', 'Approve & continue') : text('提交终审', 'Send to final review')) : text('终审通过', 'Approve final review'), includeItems));
      $$('img', dialog).forEach(img => img.addEventListener('error', () => { img.closest('figure').querySelector('figcaption').insertAdjacentHTML('afterbegin', `<p>${text('图片加载失败', 'Image unavailable')}</p>`); img.remove(); }));
      const decisionURL = platform ? `${endpoint}?stage=${resource.approval_status}` : endpoint;
      const current = $('.nav.active')?.dataset.view;
      bindReviewDecision(dialog, decisionURL, { content_version: detail.content_version }, async action => {
        await refresh();
        if (initial && platform && action === 'approve' && $('.nav.active')?.dataset.view === current) {
          await openContentReview(type, id, true, refresh);
        }
      });
    } catch (err) { if (dialog.open) $('.saas-review-body', dialog).textContent = err.message; }
  }

  function priceText(plan) {
    const amount = Number(plan.price_monthly_cents || 0) / 100;
    let formatted;
    try {
      formatted = new Intl.NumberFormat(isZh() ? 'zh-CN' : 'en-US', { style: 'currency', currency: plan.currency || 'CNY' }).format(amount);
    } catch { formatted = `${esc(plan.currency || 'CNY')} ${amount.toFixed(2)}`; }
    return `${formatted} / ${text('30 天', '30 days')}`;
  }

  function featuresText(plan) {
    try {
      const features = JSON.parse(plan.features_json || '{}');
      const labels = { analytics: text('统计分析', 'Analytics'), approval: text('内容审批', 'Content approval'), routing: text('流量路由', 'Traffic routing'), audit: text('审计日志', 'Audit logs'), custom: text('定制服务', 'Customization') };
      return esc(Array.isArray(features) ? features.join(', ') : Object.entries(features).map(([key, value]) => `${labels[key] || key}: ${typeof value === 'boolean' ? (value ? text('支持', 'Enabled') : text('不支持', 'Disabled')) : JSON.stringify(value)}`).join(' · ') || '-');
    } catch { return esc(plan.features_json || '-'); }
  }

  async function openSubscriptionReview(id, refresh) {
    const dialog = openReviewDialog(text('套餐申请详情', 'Plan request details'));
    const endpoint = `/api/admin/saas/platform/subscription-requests/${id}`;
    try {
      const detail = (await api(endpoint)).data;
      if (!dialog.open) return;
      const request = detail.request, quota = detail.quota, from = detail.from_plan, to = detail.to_plan;
      const limits = [
        ['max_members', text('成员', 'Members'), quota.members_used], ['max_short_links', text('短链', 'Short links'), quota.short_links_used],
        ['max_live_qrs', text('活码', 'Live QR'), quota.live_qrs_used], ['max_targets_per_link', text('每条短链目标数', 'Targets per link'), null],
        ['monthly_visits', text('月访问量', 'Monthly visits'), quota.monthly_visits_used],
      ];
      const exceeded = limits.filter(([key, , used]) => used !== null && Number(to[key]) > 0 && used > to[key]);
      const warnings = [
        ...(exceeded.length ? [text('当前用量超出申请套餐额度：', 'Current usage exceeds requested limits: ') + exceeded.map(([, label]) => label).join('、')] : []),
        ...(quota.plan.id !== from.id ? [text('租户当前套餐已与提交时不同，请核对后再审批。', 'The current plan has changed since this request was submitted.')] : []),
        ...(to.status !== 'active' ? [text('申请套餐目前已停用。', 'The requested plan is currently disabled.')] : []),
      ];
      const requestInfo = reviewSection(text('申请信息', 'Request'), definitionHTML([
        [text('租户', 'Tenant'), `${esc(detail.tenant.name)} · ${esc(detail.tenant.slug)}`],
        [text('租户状态', 'Tenant status'), statusText(detail.tenant.status)],
        [text('申请人', 'Requested by'), accountText(detail.requester)], [text('租户所有者', 'Tenant owner'), accountText(detail.tenant_owner)],
        [text('申请时间', 'Requested'), dateText(request.created_at)],
      ]));
      const comparison = reviewSection(text('价格与额度对比', 'Price & quota comparison'), `<div class="saas-table-wrap saas-plan-comparison"><table><thead><tr><th>${text('项目', 'Item')}</th><th>${text('原套餐', 'Previous plan')}<small>${esc(from.name)}</small></th><th>${text('申请套餐', 'Requested plan')}<small>${esc(to.name)}</small></th><th>${text('当前用量', 'Current usage')}</th></tr></thead><tbody>
        <tr><th>${text('单期价格', 'Term price')}</th><td>${priceText(from)}</td><td>${priceText({price_monthly_cents:request.amount, currency:request.currency})}</td><td>-</td></tr>
        ${limits.map(([key, label, used]) => `<tr><th>${label}</th><td>${limitText(from[key])}</td><td class="${from[key] !== to[key] ? 'saas-plan-changed' : ''}">${limitText(to[key])}</td><td>${used === null ? '-' : Number(used || 0).toLocaleString()}</td></tr>`).join('')}
        <tr><th>${text('说明', 'Description')}</th><td>${esc(from.description || '-')}</td><td>${esc(to.description || '-')}</td><td>-</td></tr>
        <tr><th>${text('功能', 'Features')}</th><td>${featuresText(from)}</td><td>${featuresText(to)}</td><td>-</td></tr>
      </tbody></table></div>`);
      const subscriptionInfo = reviewSection(text('当前订阅', 'Current subscription'), definitionHTML([
        [text('当前套餐', 'Current plan'), esc(quota.plan.name)], [text('订阅状态', 'Subscription status'), statusText(quota.subscription.status)],
        [text('用量周期', 'Usage period'), esc(quota.period_key)], [text('订阅开始', 'Period start'), dateText(quota.subscription.current_period_start)],
        [text('订阅到期', 'Period end'), dateText(quota.subscription.current_period_end)], [text('审批结果', 'Review note'), esc(request.review_note || '-')],
      ]));
      const warningHTML = warnings.length ? `<div class="saas-review-warning" role="status"><i class="ph ph-warning" aria-hidden="true"></i><div>${warnings.map(warning => `<p>${esc(warning)}</p>`).join('')}</div></div>` : '';
      $('.saas-review-body', dialog).innerHTML = `<div class="saas-review-summary"><span class="type-pill">${text('套餐变更', 'Plan change')} · #${request.id}</span><h3>${esc(from.name)} <i class="ph ph-arrow-right" aria-hidden="true"></i> ${esc(to.name)}</h3><span>${statusText(request.status)}</span><p>${esc(detail.tenant.name)} · ${accountText(detail.requester)}</p></div>${reviewSection(text('申请说明', 'Request note'), `<p class="saas-review-request-note">${esc(request.note || text('未填写', 'Not provided'))}</p>`)}${warningHTML}${comparison}${requestInfo}${subscriptionInfo}`;
      dialog.insertAdjacentHTML('beforeend', reviewFooter(request.status === 'pending', request.amount ? text('批准，等待支付', 'Approve for payment') : text('批准并生效', 'Activate')));
      bindReviewDecision(dialog, endpoint, {}, refresh);
    } catch (err) { if (dialog.open) $('.saas-review-body', dialog).textContent = err.message; }
  }

  const platformPath = '/api/admin/saas/platform';
  const filters = {tab:'pending', query:''};
  async function inbox(platform) {
    if (!platform && !canReview()) return [];
    const [reviews, requests] = await Promise.all([
      api(platform ? platformPath + '/reviews?stage=all_pending' : '/api/admin/saas/reviews'),
      platform ? api(platformPath + '/subscription-requests') : Promise.resolve({data:[]})
    ]);
    const plans = requests.data.map(r => ({...r, resource_type:'plan', updated_at:r.created_at, approval_status:r.status}));
    return [...reviews.data, ...plans].sort((a,b) => new Date(a.updated_at) - new Date(b.updated_at));
  }

  const pending = row => ['tenant_pending','platform_pending','pending'].includes(row.approval_status);
  function inboxHTML(rows) {
    return `<div class="inbox-list">${rows.map(row => {
      const plan = row.resource_type === 'plan';
      const icon = plan ? 'credit-card' : row.resource_type === 'short_link' ? 'link-simple' : 'qr-code';
      const title = plan ? `${row.from_plan} → ${row.to_plan}` : row.title || row.code;
      const detail = plan ? money(row.amount, row.currency) : `${resourceLabel(row.resource_type)} · ${row.code} · v${row.content_version}`;
      return `<button type="button" class="inbox-row" data-kind="${row.resource_type}" data-id="${row.resource_id || row.id}">
        <span class="inbox-symbol ${icon}"><i class="ph-duotone ph-${icon}"></i></span>
        <span class="inbox-title"><strong>${esc(title)}</strong><small>${esc(detail)}</small></span>
        <span class="inbox-tenant">${esc(row.tenant_name)}</span>
        <span class="phase ${row.approval_status}">${statusText(row.approval_status)}</span>
        <time>${dateText(row.updated_at)}</time>
        <span class="inbox-action">${pending(row) ? text('审批','Review') : text('详情','Details')}<i class="ph ph-caret-right"></i></span>
      </button>`;
    }).join('') || `<div class="queue-empty"><i class="ph-duotone ph-check-circle"></i>${text('没有匹配的审批事项','No matching reviews')}</div>`}</div>`;
  }
  function bindInbox(platform, refresh) {
    $$('button.inbox-row').forEach(b => b.onclick = () => {
      if (b.dataset.kind === 'plan') openSubscriptionReview(b.dataset.id, refresh);
      else openContentReview(b.dataset.kind, b.dataset.id, platform, refresh);
    });
  }

  async function renderApprovals() {
    setPage(text('租户审批','Workspace review'), '', 'approvals');
    if (!canReview()) throw new Error(text('没有审批权限','Review access required'));
    const rows = await inbox(false);
    if (!isCurrent('approvals')) return;
    content().innerHTML = `<section class="queue"><h2>${text('待初审','Initial review')} <span class="count-badge">${rows.length}</span></h2>${inboxHTML(rows)}</section>`;
    bindInbox(false,renderApprovals);
  }

  async function renderPlatform() {
    setPage(text('审批中心','Review center'), '', 'platform');
    const rows = await inbox(true);
    if (!isCurrent('platform')) return;
    const tabs = [
      ['pending',text('全部待办','Pending'),pending],
      ['tenant',text('初审','Initial'),r => r.approval_status === 'tenant_pending'],
      ['platform',text('终审','Final'),r => r.approval_status === 'platform_pending'],
      ['plans',text('套餐申请','Plan requests'),r => r.approval_status === 'pending'],
      ['history',text('套餐记录','Plan history'),r => r.resource_type === 'plan' && !pending(r)],
      ['tenants',text('租户','Tenants')]
    ];
    content().innerHTML = `<section class="queue">
      <div class="queue-bar"><div class="queue-tabs">${tabs.map(([name,label,match])=>`<button data-tab="${name}">${label}${match ? ` <span>${rows.filter(match).length}</span>` : ''}</button>`).join('')}</div>
      <label class="queue-search"><i class="ph ph-magnifying-glass"></i><input type="search" id="queueSearch" value="${esc(filters.query)}" placeholder="${text('搜索租户、标题、短码','Search tenant, title, code')}"></label></div>
      <div id="queueResults"></div></section>`;
    const results = $('#queueResults');
    let timer;
    async function draw() {
      const query = filters.query.trim().toLowerCase();
      const [, ,match] = tabs.find(([name])=>name === filters.tab);
      $$('[data-tab]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.tab === filters.tab)));
      if (match) {
        results.innerHTML = inboxHTML(rows.filter(match).filter(r => [r.title,r.code,r.tenant_name,r.from_plan,r.to_plan,r.note].some(v => String(v || '').toLowerCase().includes(query))));
        bindInbox(true, renderPlatform);
        return;
      }
      try {
        const tenants = await api(platformPath+'/tenants?limit=100&q='+encodeURIComponent(query));
        if (filters.tab !== 'tenants' || query !== filters.query.trim().toLowerCase()) return;
        results.innerHTML = `<div class="inbox-list">${tenants.data.map(t => `<div class="tenant-line"><strong>${esc(t.name)}</strong><span>${esc(t.slug)}</span><span class="phase">${statusText(t.status)}</span></div>`).join('') || `<div class="queue-empty">${text('没有匹配的租户','No tenants found')}</div>`}</div>`;
      } catch (err) { toast(err.message,true); }
    }
    $$('[data-tab]').forEach(btn => btn.onclick = () => { filters.tab=btn.dataset.tab; draw(); });
    $('#queueSearch').oninput = e => {
      filters.query = e.target.value;
      clearTimeout(timer);
      timer=setTimeout(draw,filters.tab === 'tenants' ? 250 : 0);
    };
    await draw();
  }

  async function renderView(view) {
    try {
      if (view === 'workspace') return await renderWorkspace();
      if (view === 'routing') return await renderRouting();
      if (view === 'subscription') return await renderSubscription();
      if (view === 'approvals') return await renderApprovals();
      if (view === 'platform') return await renderPlatform();
    } catch (err) {
      if (!isCurrent(view)) return;
      content().innerHTML = `<div class="empty"><strong>${text('加载失败', 'Load failed')}</strong><p>${esc(err.message)}</p></div>`;
      toast(err.message, true);
    }
  }

  window.workspace = {
    init: loadBootstrap, render: renderView, canReview, openContentReview,
    inbox, inboxHTML, bindInbox,
    resetFilters() { filters.tab='pending'; filters.query=''; },
    localize() { if (bootstrap) { updateWorkspaceSwitcher(); updateSaaSNav(); } }
  };
})();
