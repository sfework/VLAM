import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Tabs, Select, Empty as SemiEmpty, Typography, Tag, TextArea } from '@douyinfe/semi-ui';
import { ContentPage, DataTable, ToastUI } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 记忆页（/Memories）：常驻上下文 + 按类型分组的记忆条目。
 *
 * 与文件浏览器的分工：这里按「记忆语义」组织（类型、时间），
 * 文件浏览器按「URI 树」组织。日常维护用这里，排查结构问题用文件浏览器。
 *
 * profile.md / soul.md 是常驻上下文：每轮都进提示词、不参与检索，
 * 因此只放高价值且恒定成立的内容（放多了会挤占 token 预算且无法被冷却剔除）。
 */
class Memories extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            projects: [],
            projectId: '',
            loading: false,
            memories: [],
            profile: '',
            soul: '',
            saving: false,
            refining: false,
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
    onLoad = () => {
        if (!this.state.projectId) return;
        this.setState({ loading: true });
        Promise.all([
            Net.api.memories.list(this.state.projectId),
            Net.api.memories.getProfile(this.state.projectId),
        ]).then(([m, p]) => {
            this.setState({
                loading: false,
                memories: m.success ? (m.data.memories ?? []) : [],
                profile: p.success ? (p.data.profile ?? '') : '',
                soul: p.success ? (p.data.soul ?? '') : '',
            });
        });
    };
    save = () => {
        this.setState({ saving: true });
        Net.api.memories.saveProfile({
            projectId: this.state.projectId,
            profile: this.state.profile,
            soul: this.state.soul,
        }).then(result => {
            this.setState({ saving: false });
            if (result.success) {
                ToastUI.success('已保存（对新会话生效）');
                this.onLoad();
            }
        });
    };
    /**
     * 手工凝练画像（force 路径：把现有记忆全量交给模型重整）。
     *
     * 自动触发在每次会话提交之后，只带本轮变更；这里用于清理已经攒下
     * 过时内容的画像。后端在失败/超长时保留原文，所以可放心重试。
     */
    refine = () => {
        this.setState({ refining: true });
        Net.api.memories.refineProfile(this.state.projectId).then(result => {
            this.setState({ refining: false });
            if (!result.success) return;
            const r = result.data ?? {};
            if (r.status === 'updated') ToastUI.success(`已凝练（${r.chars ?? 0} 字）：${r.reason}`);
            else if (r.status === 'failed') ToastUI.error(`凝练失败，已保留原画像：${r.reason}`);
            else ToastUI.info(`未变更（${r.reason}）`);
            this.onLoad();
        });
    };
    render() {
        const { projects, projectId, memories, loading } = this.state;
        const projectOptions = projects.map(p => ({ label: p.name, value: p.id }));
        /**
         * 布局：外层固定高度 + flex 列，让表格撑满可视区。
         *
         * 之前外层是 `overflow:auto` + `display:block`，DataTable 的 calcHeight
         * 算不出可用高度，只能退化用它内置的 `scroll.y=300`（实测表体卡在 268px），
         * 一屏 854px 里只用了 415px，剩下全是空白。
         *
         * 关键仍是 `minHeight: 0`：flex 子项默认 `min-height:auto` 会被内容撑开。
         */
        return <ContentPage loading={loading}
            style={{
                flex: 1, width: '100%', minHeight: 0,
                overflow: 'hidden', display: 'flex', flexDirection: 'column',
                alignItems: loading ? 'center' : 'stretch',
                justifyContent: loading ? 'center' : 'flex-start',
            }}>
            {!projectId ? <SemiEmpty title="尚无项目" description="先给网关发一轮对话，或在项目页手工登记" /> : <>
                <Tabs className='memTabs'
                    tabBarExtraContent={
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <Select value={projectId} optionList={projectOptions} style={{ width: 240 }}
                                placeholder="暂无项目" onChange={this.selectProject} />
                            <Button onClick={this.onLoad}>刷新</Button>
                        </div>
                    }>
                    <Tabs.TabPane tab='记忆条目' itemKey='list'>
                        <MemTable rows={memories} />
                    </Tabs.TabPane>
                    <Tabs.TabPane tab='常驻上下文' itemKey='profile'>
                        <div style={{ height: '100%', minHeight: 0, overflow: 'auto' }}>
                        <Typography.Paragraph type='tertiary' style={{ fontSize: 12 }}>
                            soul.md 放静态 Agent 指令（必须 / 禁止），profile.md 放项目画像。
                            两者每轮注入、不参与检索，因此改动只对新会话生效。
                            profile.md 会在每次会话提交后自动凝练（开关：设置 → 画像自动凝练）。
                        </Typography.Paragraph>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                            <div>
                                <Typography.Text strong>soul.md</Typography.Text>
                                <TextArea value={this.state.soul} rows={16} style={{ marginTop: 6 }}
                                    placeholder="例如：所有代码注释用中文；禁止引入新依赖；回答必须给出文件路径。"
                                    onChange={(v) => this.setState({ soul: v })} />
                            </div>
                            <div>
                                <Typography.Text strong>profile.md</Typography.Text>
                                <TextArea value={this.state.profile} rows={16} style={{ marginTop: 6 }}
                                    placeholder="项目定位、技术栈与关键约定、当前状态与关键决策、已知坑。"
                                    onChange={(v) => this.setState({ profile: v })} />
                            </div>
                        </div>
                        <Button theme='solid' type='primary' style={{ marginTop: 12 }}
                            loading={this.state.saving} onClick={this.save}>保存</Button>
                        <Button style={{ marginTop: 12, marginLeft: 8 }}
                            loading={this.state.refining} onClick={this.refine}
                            title="把项目现有记忆全量交给模型重整画像，用于清理已积累的过时内容">
                            凝练画像
                        </Button>
                        </div>
                    </Tabs.TabPane>
                </Tabs>
            </>}
        </ContentPage>;
    }
}

function MemTable({ rows }) {
    if (!rows.length) {
        return <SemiEmpty title="暂无记忆" description="记忆由会话提交后自动提取，也可通过 MCP 的 remember 工具写入" />;
    }
    // 类型取自 URI 的 /memories/{type}/ 段（URI 列本身不展示，但仍作为数据源与行 key）
    const withType = rows.map(m => ({
        ...m,
        type: (String(m.uri).match(/\/memories\/([^/]+)\//) ?? [])[1] ?? 'other',
    }));
    const columns = [
        {
            title: '类型', dataIndex: 'type', width: 120,
            render: (t) => <Tag size='small' color='light-blue'>{t}</Tag>,
        },
        {
            // 摘要列不给宽度：让它吃掉富余空间。
            // 单行省略 + title 悬停看全文：摘要动辄两三行，换行会把行高撑开，
            // 一屏只能显示几条。
            title: 'L0 摘要', dataIndex: 'abstract', ellipsis: true,
            render: (text) => {
                if (!text) return <Typography.Text type='tertiary'>（无摘要）</Typography.Text>;
                return <span title={text} style={{
                    display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                }}>{text}</span>;
            },
        },
        {
            // 176 = toLocaleString() 实测文本宽 143 + 单元格左右内边距 32（不足会被截断成 "2026/12/19 12:1"）
            title: '更新', dataIndex: 'updatedAt', width: 176,
            render: (t) => t
                ? <span style={{ whiteSpace: 'nowrap' }}>{new Date(t).toLocaleString()}</span>
                : '-',
        },
    ];
    return     <DataTable loading={false} rowKey='uri' className='rowTall' columns={columns} dataSource={Net.ToPagination(withType)} />;
}

export default withRouter(Memories);
