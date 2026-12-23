import { ToastUI } from './Component';

/**
 * 请求层（同款约定）：调用姿势 Net.api.<资源>.<动作>(body) → { success, code, message, data }。
 *
 * 与 NLAM 的差异：VLAM 后端是 REST 风格（GET/PUT/DELETE + `{ ok: true }`），
 * 而非统一 POST /api/<资源>/<动作>。这里做一层收口，让所有视图只面对统一包络，
 * Component 套件（DataTable / UIFormModal / ToastUI）无需感知差异。
 * 失败统一走 ToastUI 提示，视图只在需要额外处理时判断 success。
 */

async function request(path, options = {}) {
    const { method = 'GET', body, timeoutMs = 60_000 } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(path, {
            method,
            headers: body === undefined ? undefined : { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) {
            const message = json?.error?.message ?? `HTTP ${res.status}`;
            ToastUI.error(message);
            return { success: false, code: res.status, message, data: null };
        }
        // VLAM 部分端点（/api/fs/*）以 200 + { error } 的形状报错，这里统一收敛。
        if (json && json.error) {
            const message = json.error.message ?? '请求失败';
            ToastUI.error(message);
            return { success: false, code: json.error.code ?? -1, message, data: null };
        }
        return { success: true, code: 0, message: '', data: json };
    } catch (e) {
        const message = e?.name === 'AbortError' ? '请求超时' : String(e?.message ?? e);
        ToastUI.error(message);
        return { success: false, code: -1, message, data: null };
    } finally {
        clearTimeout(timer);
    }
}

/** 客户端分页模型：VLAM 的列表接口一次返回全量，分页交给表格侧。 */
function toPagination(list, pageSize = 30) {
    const arr = Array.isArray(list) ? list : [];
    return {
        list: arr,
        totalCount: arr.length,
        page: 1,
        pageSize,
        totalPage: Math.max(1, Math.ceil(arr.length / pageSize)),
        hasNextPage: false,
        hasPreviousPage: false,
    };
}

const enc = encodeURIComponent;

const api = {
    projects: {
        list: () => request('/api/projects'),
        create: (path) => request('/api/projects', { method: 'POST', body: { path } }),
        connList: (id) => request(`/api/projects/${enc(id)}/connections`),
        connSave: (id, conn) => request(`/api/projects/${enc(id)}/connections`, { method: 'POST', body: conn }),
        connDelete: (id, connId) => request(`/api/projects/${enc(id)}/connections/${enc(connId)}`, { method: 'DELETE' }),
        update: (id, body) => request(`/api/projects/${enc(id)}`, { method: 'PUT', body }),
        delete: (id) => request(`/api/projects/${enc(id)}`, { method: 'DELETE' }),
    },

    models: {
        /** category / keyword 为服务端过滤（与 NLAM 的搜索区一致）。 */
        list: (filter = {}) => {
            const qs = new URLSearchParams();
            if (filter.category) qs.set('category', filter.category);
            if (filter.keyword) qs.set('keyword', filter.keyword);
            const s = qs.toString();
            return request(`/api/models${s ? `?${s}` : ''}`);
        },
        create: (body) => request('/api/models', { method: 'POST', body }),
        update: (id, body) => request(`/api/models/${enc(id)}`, { method: 'PUT', body }),
        delete: (id) => request(`/api/models/${enc(id)}`, { method: 'DELETE' }),
        fetchList: (url, key) => request('/api/models/fetch-list', { method: 'POST', body: { url, key } }),
    },

    settings: {
        list: () => request('/api/settings'),
        set: (key, value) => request(`/api/settings/${enc(key)}`, { method: 'PUT', body: { value } }),
    },

    fs: {
        ls: (uri, opts = {}) => {
            // 兼容旧调用 ls(uri, true)（第二个参数是 recursive 布尔）
            const o = typeof opts === 'boolean' ? { recursive: opts } : opts;
            const qs = new URLSearchParams({ uri });
            if (o.recursive) qs.set('recursive', 'true');
            if (o.dirsOnly) qs.set('dirsOnly', 'true');
            return request(`/api/fs?${qs.toString()}`);
        },
        node: (uri) => request(`/api/fs/node?uri=${enc(uri)}`),
        read: (uri, level = 2) => request(`/api/fs/read?uri=${enc(uri)}&level=${level}`),
        write: (uri, content) => request('/api/fs/write', { method: 'POST', body: { uri, content } }),
        remove: (uri, recursive = false) =>
            request(`/api/fs?uri=${enc(uri)}${recursive ? '&recursive=true' : ''}`, { method: 'DELETE' }),
        move: (from, to) => request('/api/fs/move', { method: 'POST', body: { from, to } }),
        reindex: (uri) => request('/api/fs/reindex', { method: 'POST', body: { uri } }),
    },

    memories: {
        list: (projectId) => request(`/api/memory?projectId=${enc(projectId)}`),
        getProfile: (projectId) => request(`/api/profile?projectId=${enc(projectId)}`),
        saveProfile: (body) => request('/api/profile', { method: 'PUT', body }),
        refineProfile: (projectId) => request('/api/profile/refine', { method: 'POST', body: { projectId } }),
    },

    sessions: {
        list: (projectId) => request(`/api/sessions?projectId=${enc(projectId)}`),
        messages: (projectId, filter = {}) => {
            const qs = new URLSearchParams({ projectId });
            if (filter.keyword) qs.set('keyword', filter.keyword);
            if (filter.role) qs.set('role', filter.role);
            if (filter.archived === true || filter.archived === false) qs.set('archived', String(filter.archived));
            return request(`/api/sessions/messages?${qs.toString()}`);
        },
    },

    denoise: {
        list: () => request('/api/denoise'),
        create: (body) => request('/api/denoise', { method: 'POST', body }),
        update: (id, body) => request(`/api/denoise/${enc(id)}`, { method: 'PUT', body }),
        delete: (id) => request(`/api/denoise/${enc(id)}`, { method: 'DELETE' }),
    },

    prompts: {
        list: (filter = {}) => {
            const qs = new URLSearchParams();
            if (filter.keyword) qs.set('keyword', filter.keyword);
            if (filter.active === true || filter.active === false) qs.set('active', String(filter.active));
            const s = qs.toString();
            return request(`/api/prompts${s ? `?${s}` : ''}`);
        },
        create: (body) => request('/api/prompts', { method: 'POST', body }),
        update: (id, body) => request(`/api/prompts/${enc(id)}`, { method: 'PUT', body }),
        delete: (id) => request(`/api/prompts/${enc(id)}`, { method: 'DELETE' }),
    },

    logs: {
        list: () => request('/api/logs'),
        content: (file, limit = 500) => request(`/api/logs/content?file=${enc(file)}&limit=${limit}`),
    },

    diagnostics: {
        recall: (body) => request('/api/diagnostics/recall', { method: 'POST', body }),
        find: (body) => request('/api/diagnostics/find', { method: 'POST', body }),
        ledger: (projectId, sessionKey) =>
            request(`/api/diagnostics/ledger?projectId=${enc(projectId)}&sessionKey=${enc(sessionKey)}`),
    },

    tools: {
        list: () => request('/api/tools'),
    },
};

const Net = {
    api,
    request,
    ToPagination: toPagination,
    GetPaginationModel: (pageSize) => toPagination([]),
    GetPaginationRequest: (pageSize) => ({ page: 1, pageSize: pageSize || 30 }),
};

export default Net;
