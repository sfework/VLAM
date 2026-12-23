import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Tag, Typography, Modal, Table, Empty as SemiEmpty } from '@douyinfe/semi-ui';
import { TablePage, DataTable, ModalCloseButton } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 工具库页（/api/tools）：MCP 端点实际开放的只读工具清单。
 *
 * 数据源直接是本服务 MCP Server 注册用的 TOOL_DEFS，因此这里看到的就是
 * 客户端（Claude Code / Cline / Copilot 等）会拿到的工具，不会出现
 * 「界面上一套、实际一套」。工具集固定，无增删改，也无检索需求（仅 18 条，
 * 分组标签已能一眼定位），故不设搜索区。
 *
 * 分组、限流标记、参数清单都由后端给出：这些是 MCP 侧的既有知识，
 * 前端不该重复维护一份会过期的副本。
 */

const groupColors = {
    检索: 'light-blue',
    浏览: 'cyan',
    写入: 'orange',
    会话: 'light-green',
    数据库: 'pink',
    其他: 'grey',
};

class Tools extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            loading: false,
            data: Net.ToPagination([]),
            searchFamilyLimit: 0,
            detail: null,
        };
    }
    componentDidMount() { this.onLoad(); }
    onLoad = () => {
        this.setState({ loading: true });
        Net.request('/api/tools').then(result => {
            if (result.success) {
                this.setState({
                    data: Net.ToPagination(result.data.tools ?? []),
                    searchFamilyLimit: result.data.searchFamilyLimit ?? 0,
                    loading: false,
                });
            } else {
                this.setState({ loading: false });
            }
        });
    };
    openDetail = (tool) => () => this.setState({ detail: tool });
    columns = () => [
        {
            title: '分组', dataIndex: 'group', width: 100,
            render: (text) => <Tag color={groupColors[text] || 'grey'}>{text}</Tag>,
        },
        {
            title: '名称', dataIndex: 'name', width: 200, ellipsis: true,
            render: (text, item) => <span>
                <span style={{ fontFamily: 'var(--semi-font-family-code, monospace)' }}>{text}</span>
                {item.rateLimited
                    ? <Tag size='small' color='amber' style={{ marginLeft: 6 }}
                        title={`检索族（search / find / grep / glob）共享每轮 ${this.state.searchFamilyLimit} 次调用上限，防止模型陷入检索死循环`}>
                        限流
                    </Tag>
                    : null}
            </span>,
        },
        { title: '标题', dataIndex: 'title', width: 200, ellipsis: true },
        {
            // 描述列不给宽度：让它吃掉富余空间。
            // 否则 Semi 在表宽大于列宽合计时会把多余宽度等比摊给所有列，
            // 操作列被撑宽后按钮与列右缘之间就会重新出现空白。
            title: '描述', dataIndex: 'description', ellipsis: true,
            render: (text) => text || '-',
        },
        {
            /**
             * 88 = 详情按钮 56 + 单元格左右内边距 32。
             * 不用 fixed:'right'：Semi 会给固定列画 1px 分隔线，
             * 而本表宽度足够、不会横向滚动，那道线只会显得像多余的分割。
             */
            title: '操作', dataIndex: 'operate', width: 88, align: 'right',
            render: (text, item) => <Button onClick={this.openDetail(item)}>详情</Button>,
        },
    ];
    render() {
        const { data, loading, searchFamilyLimit, detail } = this.state;
        return <TablePage>
            <DataTable loading={loading}
                rowKey='name' columns={this.columns()} dataSource={data} />
            <DetailModal tool={detail} searchFamilyLimit={searchFamilyLimit}
                onClose={() => this.setState({ detail: null })} />
        </TablePage>;
    }
}

function DetailModal({ tool, searchFamilyLimit, onClose }) {
    if (!tool) return null;
    const params = tool.params ?? [];
    const columns = [
        {
            title: '参数', dataIndex: 'name', width: 160,
            render: (t) => <span style={{ fontFamily: 'var(--semi-font-family-code, monospace)' }}>{t}</span>,
        },
        {
            title: '必填', dataIndex: 'required', width: 60,
            render: (t) => t ? <Tag size='small' color='red'>是</Tag> : <span style={{ opacity: 0.5 }}>—</span>,
        },
        { title: '类型', dataIndex: 'type', width: 80 },
        // 说明列不给宽度：让它吃掉剩余空间，弹窗内不必再横向滚动
        { title: '说明', dataIndex: 'description', render: (t) => t || '-' },
    ];
    return <Modal
        title={tool.title}
        visible
        width={800}
        centered
        footer={<ModalCloseButton onClose={onClose} />}
        onCancel={onClose}
        closeOnEsc
    >
        {/*
         * 正文自己管两件事：四周内边距 + 纵向滚动。
         *
         * Semi 的 .semi-modal-body 默认 padding:0，正文会直接贴着弹窗底边；
         * 参数一多又会顶破视口。因此这里显式给底部内边距，
         * 并把最大高度绑到视口（减去 header 与上下留白）。
         */}
        <div style={{ padding: '0 0 24px', maxHeight: 'calc(100vh - 220px)', overflowY: 'auto' }}>
            <div style={{ marginBottom: 10 }}>
                <Typography.Text type='tertiary'>工具名：</Typography.Text>
                <Typography.Text style={{ fontFamily: 'var(--semi-font-family-code, monospace)' }}>{tool.name}</Typography.Text>
                <Tag color={groupColors[tool.group] || 'grey'} style={{ marginLeft: 10 }}>{tool.group}</Tag>
                {tool.rateLimited
                    ? <Tag color='amber' style={{ marginLeft: 6 }}
                        title={`检索族共享每轮 ${searchFamilyLimit} 次调用上限`}>
                        限流
                    </Tag>
                    : null}
            </div>
            <Typography.Paragraph style={{ marginBottom: 12 }}>{tool.description}</Typography.Paragraph>
            <Typography.Title heading={6} style={{ margin: '0 0 8px' }}>参数（{params.length}）</Typography.Title>
            {params.length === 0
                ? <SemiEmpty title="无参数" />
                : <Table size='small' rowKey='name' columns={columns} dataSource={params}
                    pagination={false} />}
        </div>
    </Modal>;
}

export default withRouter(Tools);
