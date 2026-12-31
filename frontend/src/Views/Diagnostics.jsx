import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Select, Typography, Table, Tag, Input, TextArea, Empty as SemiEmpty, Descriptions, Modal } from '@douyinfe/semi-ui';
import { ContentPage, ModalCloseButton } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 召回诊断页（/Diagnostics）。
 *
 * 这是排查「注入质量」的主要工具：输入一句话，看完整链路每一步的结果——
 * 规划出哪些查询、检索到多少候选、冷却掉多少、装配后剩几条、是否重排、是否裁决。
 * 只看到「注入了 3 条」无法判断问题出在哪一环，所以每一步单独暴露。
 */
class Diagnostics extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            projects: [],
            projectId: '',
            message: '',
            sessionKey: `diag-${Date.now()}`,
            busy: false,
            recall: null,
            findResult: null,
        };
    }
    componentDidMount() {
        Net.api.projects.list().then(result => {
            if (!result.success) return;
            const projects = result.data.projects ?? [];
            this.setState({ projects, projectId: projects.length ? projects[0].id : '' });
        });
    }
    runRecall = () => {
        if (!this.state.message.trim()) return;
        this.setState({ busy: true, recall: null });
        Net.api.diagnostics.recall({
            projectId: this.state.projectId,
            message: this.state.message,
            // 会话键默认带时间戳：冷却账本按会话隔离，固定键会让重复测试互相污染。
                        // 前缀固定为 diag-：用于在会话列表里区分"诊断页手工测试"与"真实工作会话"。
            sessionKey: this.state.sessionKey,
        }).then(result => {
            this.setState({ busy: false, recall: result.success ? result.data : null });
        });
    };
    runFind = () => {
        if (!this.state.message.trim()) return;
        this.setState({ busy: true, findResult: null });
        Net.api.diagnostics.find({
            projectId: this.state.projectId,
            query: this.state.message,
            limit: 10,
        }).then(result => {
            this.setState({ busy: false, findResult: result.success ? result.data : null });
        });
    };
    render() {
        const { projects, projectId, message, sessionKey, busy, recall, findResult } = this.state;
        return <ContentPage style={{ flex: 1, width: '100%', overflow: 'auto' }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
                <Select value={projectId} style={{ width: 280 }} placeholder="暂无项目"
                    optionList={projects.map(p => ({ label: p.name, value: p.id }))}
                    onChange={(v) => this.setState({ projectId: v })} />
                    <Input value={sessionKey} style={{ width: 300 }} prefix="会话键"
                    onChange={(v) => this.setState({ sessionKey: v })} />
                <Button onClick={() => this.setState({ sessionKey: `diag-${Date.now()}` })}>
                    换一个
                </Button>
            </div>

            <TextArea value={message} rows={3} style={{ marginBottom: 10 }}
                placeholder="输入一句真实的用户提问，例如：这个服务监听哪个端口"
                onChange={(v) => this.setState({ message: v })} />

            <div style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
                <Button theme='solid' type='primary' loading={busy} onClick={this.runRecall}>跑完整召回</Button>
                <Button loading={busy} onClick={this.runFind}>只看检索结果</Button>
            </div>

            {/* 结果一律用弹窗展示：链路输出较长，内联会不断把页面撑高、来回滚动丢上下文 */}
            <RecallModal outcome={recall} onClose={() => this.setState({ recall: null })} />
            <FindModal findResult={findResult} onClose={() => this.setState({ findResult: null })} />
        </ContentPage>;
    }
}

/**
 * 完整召回结果弹窗。
 *
 * 宽度给到 960、正文自身纵向滚动：链路块与条目明细都可能很长，
 * 让弹窗内部滚而不是整页滚，才能对照「链路结果」和「注入内容」。
 */
function RecallModal({ outcome, onClose }) {
    if (!outcome) return null;
    return <Modal
        title='完整召回结果'
        visible
        width={960}
        centered
        footer={<ModalCloseButton onClose={onClose} />}
        onCancel={onClose}
        closeOnEsc
    >
        <div style={{ maxHeight: 'calc(100vh - 220px)', overflowY: 'auto', paddingBottom: 8 }}>
            <RecallResult outcome={outcome} />
        </div>
    </Modal>;
}

/** 检索原始命中弹窗。 */
function FindModal({ findResult, onClose }) {
    if (!findResult) return null;
    return <Modal
        title={`检索原始命中（${(findResult.hits ?? []).length}）`}
        visible
        width={960}
        centered
        footer={<ModalCloseButton onClose={onClose} />}
        onCancel={onClose}
        closeOnEsc
    >
        <div style={{ maxHeight: 'calc(100vh - 220px)', overflowY: 'auto', paddingBottom: 8 }}>
            <FindResult hits={findResult.hits ?? []} />
        </div>
    </Modal>;
}

/** 标题与正文之间的统一间隔：Semi 的 Title 自带较大 margin，这里统一收口。 */
const SECTION_TITLE = { margin: '0 0 8px' };

function RecallResult({ outcome }) {
    const routeLabel = {
        hybrid: '正常检索',
        carried: '续接复用上轮查询',
        skipped_chat: '闲聊跳过',
        meta_request: '元请求跳过（通知/上下文压缩）',
        empty_query: '空查询 / 规划判定无需检索',
        arbiter_empty: '裁决判定全部无关',
        no_candidate: '检索无候选或已全部冷却',
        disabled: '召回总开关关闭',
    }[outcome.route] ?? outcome.route;

    return <>
        <Typography.Title heading={6} style={SECTION_TITLE}>链路结果</Typography.Title>
        <Descriptions row size='small' style={{ marginBottom: 20 }}>
            <Descriptions.Item itemKey='路由'>{routeLabel}</Descriptions.Item>
            <Descriptions.Item itemKey='规划状态'>{outcome.diag?.planStatus ?? '—'}</Descriptions.Item>
            <Descriptions.Item itemKey='规划查询'>
                {outcome.queries?.length ? outcome.queries.join(' ｜ ') : '（无）'}
            </Descriptions.Item>
            <Descriptions.Item itemKey='候选数'>{outcome.diag?.candidates ?? 0}</Descriptions.Item>
            <Descriptions.Item itemKey='冷却剔除'>{outcome.diag?.cooled ?? 0}</Descriptions.Item>
            <Descriptions.Item itemKey='裁决状态'>{outcome.diag?.arbiterStatus ?? '—'}</Descriptions.Item>
            <Descriptions.Item itemKey='最终注入'>{outcome.count} 条</Descriptions.Item>
            <Descriptions.Item itemKey='耗时'>
                规划 {outcome.timing?.plan ?? 0}ms · 检索 {outcome.timing?.retrieve ?? 0}ms
                {' '}· 装配 {outcome.timing?.assemble ?? 0}ms · 裁决 {outcome.timing?.arbitrate ?? 0}ms
                {' '}· 合计 {outcome.timing?.total ?? 0}ms
            </Descriptions.Item>
            {outcome.diag?.reason
                ? <Descriptions.Item itemKey='说明'>{outcome.diag.reason}</Descriptions.Item>
                : null}
        </Descriptions>

        <Typography.Title heading={6} style={SECTION_TITLE}>注入内容（{outcome.count}）</Typography.Title>
        {outcome.count === 0
            ? <SemiEmpty title="本轮不注入" description="这是合法结果，不是故障" />
            : <pre style={{
                background: 'var(--semi-color-fill-0)', borderRadius: 6, padding: 12, margin: 0,
                whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 12, lineHeight: 1.7,
                fontFamily: 'var(--semi-font-family-code, monospace)',
            }}>{outcome.block}</pre>}

        <Typography.Title heading={6} style={{ ...SECTION_TITLE, marginTop: 20 }}>条目明细</Typography.Title>
        <pre style={{
            background: 'var(--semi-color-fill-0)', borderRadius: 6, padding: 12, margin: 0,
            whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 12, lineHeight: 1.7,
            maxHeight: 400, overflow: 'auto',
            fontFamily: 'var(--semi-font-family-code, monospace)',
        }}>{JSON.stringify(outcome.items, null, 2)}</pre>
    </>;
}

function FindResult({ hits }) {
    const columns = [
        { title: '融合分', dataIndex: 'score', width: 90 },
        { title: '余弦', dataIndex: 'sim', width: 90 },
        {
            title: '通道', dataIndex: 'source', width: 100,
            render: (t) => <Tag size='small'>{t}</Tag>,
        },
        {
            // 摘要列不给宽度：让它吃掉富余空间。
            // 单行省略 + title 悬停看全文（摘要较长，换行会把行高撑开）
            title: 'L0 摘要', dataIndex: 'abstract', ellipsis: true,
            render: (t) => {
                if (!t) return <Typography.Text type='tertiary'>（无）</Typography.Text>;
                return <span title={t} style={{
                    display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>{t}</span>;
            },
        },
    ];
    if (!hits.length) return <SemiEmpty title="没有命中" />;
    return <Table size='small' rowKey='uri' columns={columns} dataSource={hits}
        pagination={false} scroll={{ x: 760 }} />;
}

export default withRouter(Diagnostics);
