import React from 'react';
import { withRouter, MergeSearch } from '@sfework/common';
import { Button, Select, Typography, Tag, Form, Tabs, Modal, Empty as SemiEmpty } from '@douyinfe/semi-ui';
import { ContentPage, SearchBox, DataTable, ModalCloseButton } from '../Common/Component';
import { loadTab, saveTab } from '../Common/Common';
import Net from '../Common/Net';

/**
 * 会话页（/Sessions，菜单名「会话」）。
 *
 * 两个页签，是同一批数据的两种视角：
 *  - **对话**：扁平消息列表（对齐 NLAM 的对话页签）。日常想看的是
 *    「这句话有没有被记录、有没有被归档」，不需要关心会话边界。
 *  - **会话**：每个会话一行，看它累计多少条消息、归档了没有、是否到了提交阈值。
 *
 * 两页签都是**只读**的。提交（归档对话 + 提取记忆）由调度器按阈值自动触发，
 * 手工触发只用于调试，不在管理界面暴露——误点会把本应留在上下文里的消息提前归档。
 *
 * 会话与对话的关系：会话只是对话的分组键，不存内容。归档是给对话行打
 * `archive_batch` 标记，不是删除，所以归档过的会话仍能在本页查到。
 */
class Sessions extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            projects: [],
            projectId: '',
            loading: false,
            // 页签位置存在浏览器会话里：切项目会触发 loading→卸载 Tabs，
            // 路由切走再回来组件也会重建，只靠 state 记不住用户选的那一页。
            tab: loadTab('sessions', 'messages'),
            // 对话页签
            messages: [],
            msgData: Net.ToPagination([]),
            msgSearch: { keyword: '', role: '', archived: '' },
            // 会话页签
            sessions: [],
            sessionData: Net.ToPagination([]),
            sessionSearch: { keyword: '', archived: '' },
            viewMessage: null,
        };
    }
    componentDidMount() {
        Net.api.projects.list().then(result => {
            if (!result.success) return;
            const projects = result.data.projects ?? [];
            this.setState({ projects }, () => {
                if (projects.length) this.selectProject(projects[0].id);
            });
        });
    }
    selectProject = (projectId) => this.setState({ projectId }, this.onLoad);
    /** 切页签同时落盘，保证刷新/换项目/离开再回来都停在用户选的那一页。 */
    switchTab = (key) => {
        this.setState({ tab: key });
        saveTab('sessions', key);
    };
    /** 一次拉两份：对话消息 + 会话聚合。两者同源不同粒度，同属本页。 */
    onLoad = () => {
        if (!this.state.projectId) return;
        this.setState({ loading: true });
        const pid = this.state.projectId;
        Promise.all([
            Net.api.sessions.messages(pid),
            Net.api.sessions.list(pid),
        ]).then(([m, s]) => {
            this.setState({
                loading: false,
                messages: m.success ? (m.data.messages ?? []) : [],
                sessions: s.success ? (s.data.sessions ?? []) : [],
            }, () => {
                this.applyMsgFilter(this.state.messages, this.state.msgSearch);
                this.applySessionFilter(this.state.sessions, this.state.sessionSearch);
            });
        });
    };

    /**
     * 两个列表的筛选都在前端做：接口一次给全量（消息上限 1000），
     * 筛选项都是轻量条件，前端过滤无需往返。
     */
    applyMsgFilter = (all, search) => {
        const kw = String(search.keyword ?? '').trim().toLowerCase();
        const role = String(search.role ?? '');
        const arc = String(search.archived ?? '');
        const list = (all ?? []).filter(m =>
            (!kw || String(m.content).toLowerCase().includes(kw))
            && (!role || m.role === role)
            && (arc === '' || String(!!m.archived) === arc));
        this.setState({ msgData: Net.ToPagination(list) });
    };
    applySessionFilter = (all, search) => {
        const kw = String(search.keyword ?? '').trim().toLowerCase();
        const arc = String(search.archived ?? '');
        const list = (all ?? []).filter(s =>
            (!kw || String(s.sessionKey).toLowerCase().includes(kw))
            && (arc === '' || String(!!s.archived) === arc));
        this.setState({ sessionData: Net.ToPagination(list) });
    };
    onMsgSearch = (data) => {
        const search = MergeSearch(data, this.state.msgSearch);
        this.setState({ msgSearch: search }, () => this.applyMsgFilter(this.state.messages, search));
    };
    onSessionSearch = (data) => {
        const search = MergeSearch(data, this.state.sessionSearch);
        this.setState({ sessionSearch: search }, () => this.applySessionFilter(this.state.sessions, search));
    };
    onOpenMessage = (msg) => () => {
        this.setState({ viewMessage: msg });
    };
    render() {
        const { projects, projectId, loading, tab } = this.state;
        const projectOptions = projects.map(p => ({ label: p.name, value: p.id }));
        /**
         * 布局与记忆页一致：外层固定高度 + flex 列，Tabs 撑满容器。
         *
         * 之前这里是 `overflow:auto` + `display:block`，Tabs 高度由内容决定（实测 256px），
         * 表格的 `flex:1` 因为父级是 block 而失效，表体只算出 53px，一屏 854px 用了不到三分之一。
         * 关键仍是 `minHeight:0`：flex 子项默认 `min-height:auto` 会被内容撑开。
         */
        return <ContentPage loading={loading}
            style={{
                flex: 1, width: '100%', minHeight: 0,
                overflow: 'hidden', display: 'flex', flexDirection: 'column',
                alignItems: loading ? 'center' : 'stretch',
                justifyContent: loading ? 'center' : 'flex-start',
            }}>
            {!projectId ? <SemiEmpty title="尚无项目" description="先给网关发一轮对话，或在项目页手工登记" /> : <>
                <Tabs className='memTabs' type='line' activeKey={tab} onChange={this.switchTab}
                    tabBarExtraContent={
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <Select value={projectId} optionList={projectOptions} style={{ width: 240 }}
                                placeholder="暂无项目" onChange={this.selectProject} />
                            <Button onClick={this.onLoad}>刷新</Button>
                        </div>
                    }>
                    <Tabs.TabPane tab='对话' itemKey='messages'>
                        <MessageTable
                            data={this.state.msgData}
                            search={this.state.msgSearch}
                            onSearch={this.onMsgSearch}
                            onView={this.onOpenMessage}
                        />
                    </Tabs.TabPane>
                    <Tabs.TabPane tab='会话' itemKey='sessions'>
                        <SessionTable
                            data={this.state.sessionData}
                            search={this.state.sessionSearch}
                            onSearch={this.onSessionSearch}
                        />
                    </Tabs.TabPane>
                </Tabs>

                <MessageModal msg={this.state.viewMessage}
                    onClose={() => this.setState({ viewMessage: null })} />
            </>}
        </ContentPage>;
    }
}

/**
 * 对话列表（对齐 NLAM 的对话页签）。
 *
 * 刻意**不显示 sessionKey**：日常关心的是"这句话记下来没有、归档没有"，
 * 会话是内部实现细节。需要按会话定位时去「会话」页签。
 * 归档状态用标签直观呈现，而不是让用户理解 archive_batch 是什么。
 */
function MessageTable({ data, search, onSearch, onView }) {
    const columns = [
        {
            // 64 = 「助手」两字最宽 + 内边距 32
            title: '角色', dataIndex: 'role', width: 80,
            render: (t) => <Tag size='small' color={t === 'user' ? 'green' : t === 'assistant' ? 'blue' : 'grey'}>
                {t === 'user' ? '用户' : t === 'assistant' ? '助手' : t === 'tool' ? '工具' : t}
            </Tag>,
        },
        {
            // 内容列吃掉富余宽度，单行省略，悬停看全文（与记忆页一致）
            title: '内容', dataIndex: 'content', ellipsis: true,
            render: (t) => <span title={t} style={{
                display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>{t}</span>,
        },
        {
            title: '归档', dataIndex: 'archived', width: 80, align: 'right',
            render: (t) => t
                ? <Tag size='small' color='light-blue'>已归档</Tag>
                : <span style={{ opacity: 0.5 }}>待归档</span>,
        },
        {
            // 176 = toLocaleString() 实测文本宽 143 + 内边距 32
            title: '时间', dataIndex: 'createdAt', width: 176,
            render: (t) => t
                ? <span style={{ whiteSpace: 'nowrap' }}>{new Date(t).toLocaleString()}</span>
                : '-',
        },
        {
            title: '操作', dataIndex: 'operate', width: 88, align: 'right',
            render: (t, item) => <Button onClick={onView(item)}>查看</Button>,
        },
    ];
    return <>
        <SearchBox onSearch={onSearch} initValues={search}>
            <Form.Input showClear field='keyword' label='关键字' style={{ width: 200 }} placeholder="消息内容" />
            <Form.Select showClear field='role' label='角色' style={{ width: 130 }}
                optionList={[
                    { label: '用户', value: 'user' },
                    { label: '助手', value: 'assistant' },
                    { label: '工具', value: 'tool' },
                ]} />
            <Form.Select showClear field='archived' label='归档状态' style={{ width: 130 }}
                optionList={[
                    { label: '已归档', value: 'true' },
                    { label: '待归档', value: 'false' },
                ]} />
            <SearchBox.Submit />
        </SearchBox>
        <DataTable loading={false} rowKey='id' columns={columns} dataSource={data} />
    </>;
}

/**
 * 会话列表：每个会话一行，只读。
 *
 * 不提供「记录 / 立即提交」：提交是调度器的自动行为，手工触发只用于调试。
 * 误点会把上下文提前归档，代价不可逆。需要看某次提交提取了什么时，
 * 去文件浏览器读归档目录下的 memory_diff.json。
 */
function SessionTable({ data, search, onSearch }) {
    const columns = [
        {
            // 会话键由 sha256 十六进制构成，不定长，交给自适应列吃富余宽度
            title: '会话键', dataIndex: 'sessionKey', ellipsis: true,
            render: (t) => <span title={t} style={{
                display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                fontFamily: 'var(--semi-font-family-code, monospace)', fontSize: 12,
            }}>{t}</span>,
        },
        {
            title: '消息', dataIndex: 'messages', width: 80, align: 'right',
            render: (t) => <span style={{ whiteSpace: 'nowrap' }}>{t}</span>,
        },
        {
            title: '待归档', dataIndex: 'pending', width: 88, align: 'right',
            render: (t) => t > 0
                ? <Tag size='small' color='orange'>{t}</Tag>
                : <span style={{ opacity: 0.5 }}>0</span>,
        },
        {
            title: '归档', dataIndex: 'archived', width: 80, align: 'right',
            render: (t) => t
                ? <Tag size='small' color='light-blue'>已归档</Tag>
                : <span style={{ opacity: 0.5 }}>待归档</span>,
        },
        {
            // 最近一次提交状态；failed 要能一眼看出来（这类提交已停止自动重试）
            title: '最近提交', dataIndex: 'lastStatus', width: 96, align: 'right',
            render: (t, item) => {
                if (!item.commits) return <span style={{ opacity: 0.5 }}>—</span>;
                const color = t === 'completed' ? 'green' : t === 'failed' ? 'red' : 'orange';
                return <span title={item.lastError || `累计 ${item.commits} 次提交`}>
                    <Tag size='small' color={color}>{t || '未知'}</Tag>
                </span>;
            },
        },
        {
            // 未归档会话看触发判据（离阈值还差几条），已归档会话看累计归档条数
            title: '状态', dataIndex: 'commitReason', ellipsis: true,
            render: (t, item) => item.archived
                ? <Typography.Text type='tertiary' size='small'>
                    {item.commits} 次提交 · 已归档 {item.archivedMessages} 条
                </Typography.Text>
                : <Typography.Text size='small' type={item.shouldCommit?.yes ? 'success' : 'tertiary'} title={t}>
                    {t ?? '—'}
                </Typography.Text>,
        },
        {
            // 176 = toLocaleString() 实测文本宽 143 + 内边距 32
            title: '活跃时间', dataIndex: 'lastActiveAt', width: 176,
            render: (t) => t
                ? <span style={{ whiteSpace: 'nowrap' }}>{new Date(t).toLocaleString()}</span>
                : '-',
        },
    ];
    return <>
        <SearchBox onSearch={onSearch} initValues={search}>
            <Form.Input showClear field='keyword' label='会话键' style={{ width: 260 }} placeholder="完整键或片段" />
            <Form.Select showClear field='archived' label='归档状态' style={{ width: 130 }}
                optionList={[
                    { label: '已归档', value: 'true' },
                    { label: '待归档', value: 'false' },
                ]} />
            <SearchBox.Submit />
        </SearchBox>
        <DataTable loading={false} rowKey='sessionKey' className='rowTall' columns={columns} dataSource={data} />
    </>;
}

/** 消息详情弹窗：只读展示全文（含角色/时间/归档状态）。 */
function MessageModal({ msg, onClose }) {
    if (!msg) return null;
    return <Modal title='对话内容' visible width={760} centered
        footer={<ModalCloseButton onClose={onClose} />}
        onCancel={onClose} closeOnEsc>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 10 }}>
            <Tag size='small' color={msg.role === 'user' ? 'green' : 'blue'}>
                {msg.role === 'user' ? '用户' : msg.role === 'assistant' ? '助手' : msg.role}
            </Tag>
            <Typography.Text type='tertiary' size='small'>
                {msg.createdAt ? new Date(msg.createdAt).toLocaleString() : '-'}
            </Typography.Text>
            {msg.archived ? <Tag size='small' color='light-blue'>已归档</Tag> : <Tag size='small'>待归档</Tag>}
        </div>
        <pre style={{
            whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0,
            background: 'var(--semi-color-fill-0)', borderRadius: 6, padding: 12,
            fontSize: 12.5, lineHeight: 1.7, maxHeight: 'calc(100vh - 300px)', overflow: 'auto',
            fontFamily: 'inherit',
        }}>{msg.content}</pre>
    </Modal>;
}

export default withRouter(Sessions);
