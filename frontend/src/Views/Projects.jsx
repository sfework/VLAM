import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Form, Tag, Row, Col, SideSheet, Modal, Typography } from '@douyinfe/semi-ui';
import { TablePage, SearchBox, DataTable, UIFormModal, DeleteConfirm, ToastUI } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 项目页（/）：VLAM 的一级隔离维度。
 *
 * 所有记忆/资源/技能/会话都挂在 vlam://projects/{projectId}/ 之下，跨项目不可见。
 * 项目通常由网关请求自动登记；这里补的是手工登记（免先发一轮对话）、
 * 改名/换目录、软删，以及每项目的数据库连接（供 MCP 的 sql_query 使用）。
 *
 * 换目录不丢上下文：URI 以 project_id 为路径段，与磁盘路径无关。
 */

const DB_TYPES = [
    { value: 'sqlite', label: 'SQLite' },
    { value: 'mysql', label: 'MySQL' },
    { value: 'postgresql', label: 'PostgreSQL' },
    { value: 'sqlserver', label: 'SQL Server' },
];

function getTableColumns(view) {
    // 单行不换行 + 超长省略：项目路径动辄上百字符，换行会把行高撑到三四行，
    // 一屏只能看两三条。统一 whiteSpace:nowrap 保证每行高度恒定。
    const cell = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };
    return [
        {
            title: '名称', dataIndex: 'name', width: 200, ellipsis: true, render: (t) => <span style={cell}>{t}</span>,
        },
        {
            // 路径不给固定宽度：让它吃掉富余空间。
            // 否则 Semi 在表宽大于列宽合计时会把多余宽度等比摊给所有列，
            // 操作列被撑宽后按钮与列右缘之间就会重新出现空白。
            title: '路径', dataIndex: 'path', ellipsis: true,
            render: (t) => <span style={cell} title={t}>{t}</span>,
        },
        {
            title: '节点', dataIndex: 'stats', width: 80,
            render: (stats) => stats?.nodes ?? 0,
        },
        {
            title: '记忆', dataIndex: 'stats', width: 80,
            render: (stats) => stats?.memories ?? 0,
        },
        {
            // 加宽到能完整显示 toLocaleString() 的结果（"2026/12/19 12:12:28" ≈ 19 字符）
            title: '最近活跃', dataIndex: 'lastSeenAt', width: 190,
            render: (text) => <span style={cell}>{text ? new Date(text).toLocaleString() : '-'}</span>,
        },
        {
            /**
             * 204 = 编辑 52 + 8 + 连接 52 + 8 + 删除 52 + 单元格左右内边距 32。
             * 不用 fixed:'right'：Semi 会给固定列画 1px 分隔线，
             * 而本表不需要横向滚动，那道线只会显得像多余的分割。
             */
            title: '操作', dataIndex: 'operate', width: 204, align: 'right',
            render: (text, item) => (
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <Button onClick={view.edit(item)}>编辑</Button>
                    <Button onClick={view.conns(item)}>连接</Button>
                    <DeleteConfirm content="删除后该项目下全部记忆/会话一并软删，确认？" onClick={() => view.delete(item.id)}>
                        <Button type="danger">删除</Button>
                    </DeleteConfirm>
                </div>
            ),
        },
    ];
}

class Projects extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            loading: false,
            data: Net.ToPagination([]),
            search: Net.GetPaginationRequest(30),
            connProject: null,
        };
        this.editRef = React.createRef();
        this.createRef = React.createRef();
    }
    componentDidMount() { this.onLoad(); }
    onLoad = () => {
        this.setState({ loading: true });
        Net.api.projects.list().then(result => {
            if (result.success) {
                this.setState({ data: Net.ToPagination(result.data.projects), loading: false });
            } else {
                this.setState({ loading: false });
            }
        });
    };
    onSearch = (data) => {
        // 服务端无关键字过滤：关键字在前端过滤名称与路径，与 NLAM 的搜索区语义一致。
        const keyword = String(data.keyword ?? '').trim().toLowerCase();
        const list = this.state.data.list;
        if (!keyword) { this.onLoad(); return; }
        this.setState({
            data: Net.ToPagination(list.filter(p =>
                String(p.name).toLowerCase().includes(keyword) || String(p.path).toLowerCase().includes(keyword))),
        });
    };
    create = () => this.createRef.current.set({}).show();
    edit = (item) => () => this.editRef.current.set(item, this.onLoad).show();
    conns = (item) => () => this.setState({ connProject: item });
    closeConns = () => this.setState({ connProject: null });
    delete = (id) => {
        Net.api.projects.delete(id).then(result => {
            if (result.success) {
                ToastUI.success(`已删除（含 ${result.data.removed} 个节点）`);
                this.onLoad();
            }
        });
    };
    render() {
        return <TablePage>
            <SearchBox onSearch={this.onSearch} initValues={this.state.search}>
                <Form.Input showClear field='keyword' label='关键字' style={{ width: 180 }} placeholder="名称或路径" />
                <SearchBox.Submit loading={this.state.loading} />
                <SearchBox.Actions>
                    <Button theme='solid' type='primary' onClick={this.create}>登记项目</Button>
                </SearchBox.Actions>
            </SearchBox>
            <DataTable onPagination={this.onSearch} loading={this.state.loading}
                columns={getTableColumns(this)} dataSource={this.state.data} />
            <CreateModal width={560} ref={this.createRef} onDone={this.onLoad} />
            <EditModal width={480} ref={this.editRef} />
            <ConnDrawer project={this.state.connProject} onClose={this.closeConns} />
        </TablePage>;
    }
}

/** 手工登记：免先给网关发一轮对话。已存在的路径为幂等命中（不报错）。 */
class CreateModal extends UIFormModal {
    set = (data) => { this.data = { ...(data || {}) }; return this; };
    onSubmit = async (values) => {
        const result = await Net.api.projects.create(String(values.path ?? '').trim());
        if (result.success) {
            ToastUI.success(result.data.created ? '已登记' : '该项目已存在，已刷新活跃时间');
            this.props.onDone();
            this.hide();
        }
    };
    children() {
        return <Row gutter={16}>
            <Col span={24}>
                <Form.Input field='path' label='项目绝对路径' style={{ width: '100%' }}
                    placeholder='如 E:/Code/MyProject'
                    extraText='项目是 VLAM 的一级隔离维度。登记后即可用该路径作为 MCP 工具的 project_path。'
                    rules={[{ required: true, whitespace: true, message: '路径不能为空' }]} />
            </Col>
        </Row>;
    }
}

class EditModal extends UIFormModal {
    set = (data, callback) => { this.data = { ...(data || {}) }; this.callback = callback; return this; };
    onSubmit = async (values) => {
        const result = await Net.api.projects.update(this.data.id, { name: values.name, path: values.path });
        if (result.success) {
            ToastUI.success('保存成功！');
            this.callback();
            this.hide();
        }
    };
    children() {
        return <>
            <Row gutter={16}>
                <Col span={24}>
                    <Form.Input field='name' label='名称' style={{ width: '100%' }}
                        rules={{ required: true, message: '名称不能为空' }} />
                </Col>
            </Row>
            <Row gutter={16}>
                <Col span={24}>
                    <Form.Input field='path' label='目录' style={{ width: '100%' }}
                        extraText='换目录时记忆/会话/画像按项目保留——URI 以 project_id 为路径段，与磁盘路径无关。'
                        rules={{ required: true, message: '目录不能为空' }} />
                </Col>
            </Row>
        </>;
    }
}

/** 数据库连接抽屉：列表 + 新增/删除。连接名项目内唯一，MCP 侧按名选用。 */
class ConnDrawer extends React.Component {
    constructor(props) {
        super(props);
        this.state = { loading: false, rows: [] };
        this.saveRef = React.createRef();
    }
    componentDidUpdate(prev) {
        if (prev.project !== this.props.project && this.props.project) this.onLoad();
    }
    onLoad = () => {
        const p = this.props.project;
        if (!p) return;
        this.setState({ loading: true });
        Net.api.projects.connList(p.id).then(result => {
            this.setState({ rows: result.success ? result.data.connections : [], loading: false });
        });
    };
    create = () => this.saveRef.current.set(null, this.props.project, this.onLoad).show();
    // 柯里成 (row) => () => ... ：列定义里写的是 onClick={view.edit(row)}，
    // 若不柯里，每次单元格渲染都会立刻执行 set().show()，弹窗随行数自动弹出。
    edit = (row) => () => this.saveRef.current.set(row, this.props.project, this.onLoad).show();
    remove = (id) => {
        Net.api.projects.connDelete(this.props.project.id, id).then(result => {
            if (result.success) { ToastUI.success('已删除'); this.onLoad(); }
        });
    };
    render() {
        const p = this.props.project;
        const page = Net.ToPagination(this.state.rows);
            return <SideSheet title={`数据库连接 - ${p ? p.name : ''}`} visible={!!p} onCancel={this.props.onClose} width={760}>
            <div style={{ marginBottom: 12 }}>
                <Button type="primary" onClick={this.create}>新增连接</Button>
                <span style={{ marginLeft: 12, color: 'var(--semi-color-text-2)' }}>
                    多条连接平等可用；AI 先用 MCP list_db_connections 查询连接名，再以连接名调用 sql_query。
                </span>
            </div>
            <DataTable loading={this.state.loading} columns={connColumns(this)} dataSource={page} />
            <ConnSaveModal width={560} ref={this.saveRef} />
        </SideSheet>;
    }
}

function connColumns(view) {
    return [
        { title: '连接名', dataIndex: 'name', width: 140, ellipsis: true },
        { title: '类型', dataIndex: 'dbType', width: 110, render: (t) => <Tag>{t}</Tag> },
            { title: '连接字符串', dataIndex: 'connectionString', ellipsis: true },
        {
                title: '操作', dataIndex: 'operate', width: 160,
                render: (t, row) => (
                    <span style={{ whiteSpace: 'nowrap' }}>
                        <Button onClick={view.edit(row)} size='small' style={{ marginRight: 8 }}>编辑</Button>
                        <DeleteConfirm onClick={() => view.remove(row.id)}>
                            <Button type="danger" size='small'>删除</Button>
                        </DeleteConfirm>
                    </span>
                ),
        },
    ];
}

/**
 * 连接新增/编辑弹窗。
 * 对齐 NLAM：裸连接串输入；SQLite 填文件路径（或 Data Source=.../file: URI），
 * 其余方言填 ADO.NET / URI 口径的连接串，服务端按 db_type 路由方言驱动。
 */
class ConnSaveModal extends UIFormModal {
    set = (data, project, callback) => { this.data = { ...(data || {}) }; this.project = project; this.callback = callback; return this; };
    onSubmit = async (values) => {
        const payload = {
            id: this.data.id,
            name: values.name,
            dbType: values.dbType,
            connectionString: values.connectionString,
        };
        const result = await Net.api.projects.connSave(this.project.id, payload);
        if (result.success) {
            ToastUI.success('保存成功！');
            this.callback();
            this.hide();
        }
    };
    children() {
        return <>
            <Row gutter={16}>
                <Col span={12}>
                    <Form.Input field='name' label='连接名' style={{ width: '100%' }}
                        extraText='项目内唯一，MCP 按此名选用'
                        rules={{ required: true, whitespace: true, message: '连接名不能为空' }} />
                </Col>
                <Col span={12}>
                    <Form.Select field='dbType' label='数据库类型' style={{ width: '100%' }} optionList={DB_TYPES}
                        rules={{ required: true, message: '请选择数据库类型' }} />
                </Col>
            </Row>
            <Form.TextArea field='connectionString' label='连接串' rows={4} style={{ width: '100%' }}
                placeholder='SQLite 填文件路径，如 E:/data/app.db；其他库填连接串，如 Server=host,1433;Database=db;User Id=sa;Password=…'
                rules={{ required: true, whitespace: true, message: '连接串不能为空' }} />
            <Typography.Paragraph type='tertiary' style={{ fontSize: 12, lineHeight: 1.7, marginBottom: 0 }}>
                连接串原样透传对应方言驱动；只读查询由服务端强制，SQLite 不必手动追加 readOnly 参数。
            </Typography.Paragraph>
        </>;
    }
}

export default withRouter(Projects);
