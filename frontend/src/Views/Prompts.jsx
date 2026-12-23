import React from 'react';
import { withRouter, MergeSearch } from '@sfework/common';
import { Button, Form, Tag, Switch, Typography } from '@douyinfe/semi-ui';
import { TablePage, SearchBox, DataTable, UIFormModal, ToastUI, DeleteConfirm } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 提示词页（/Prompts）。
 *
 * 多条提示词，但**生效互斥**：同一时刻最多 1 条启用（启用一条自动停用其余），
 * 生效者作为 `<prompts>` 段注入每次对话的 system。
 *
 * 与「记忆 > 常驻上下文」里 soul.md 的分工：
 *  - soul.md：项目级、单文件、项目恒定指令（"本项目必须/禁止…"）；
 *  - 提示词：全局、多条、可整套切换的指令集（跨项目复用）。
 * 两者共存，注入顺序 soul → prompts → profile。
 *
 * 启用开关只放在列表行内，编辑弹窗不重复提供——避免"弹窗里改了启用态
 * 但列表没刷新"的状态不一致，也与降噪规则页保持一致。
 */

/** 提示词内容注入的位置说明，编辑弹窗底部提示用。 */
const HINT = <>
    生效的提示词会作为 <code>&lt;prompts&gt;</code> 段注入每次对话的 system 消息，位置在 soul 之后、profile 之前。
    内容改动只对<strong>新会话</strong>生效：已有会话的快照是逐字节复用的（保上游 KV cache 前缀）。
    <br />
    全局提示词遵循「启用互斥」：同一时刻只有一条生效，启用新的一条会自动停用其余。
</>;

function columnsOf(view) {
    return [
        {
            title: '启用', dataIndex: 'isActive', width: 70,
            render: (t, item) => <Switch checked={!!t} onChange={() => view.toggle(item)} />,
        },
        {
            title: '名称', dataIndex: 'name', width: 180, ellipsis: true,
            render: (t, item) => t
                ? <Typography.Text ellipsis={{ showTooltip: true }}>{t}</Typography.Text>
                : '-',
        },
        {
            // 内容列吃掉富余宽度，单行省略，悬停看全文
            title: '内容', dataIndex: 'content', ellipsis: true,
            render: (t) => <span title={t} style={{
                display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>{t}</span>,
        },
        {
            // 170 = toLocaleString() 实测文本宽 143 + 单元格左右内边距 27
            title: '更新时间', dataIndex: 'updatedAt', width: 170,
            render: (t) => t
                ? <span style={{ whiteSpace: 'nowrap' }}>{new Date(t).toLocaleString()}</span>
                : '-',
        },
        {
            title: '操作', dataIndex: 'operate', width: 138, align: 'right',
            render: (t, item) => <span style={{ display: 'inline-flex', gap: 8 }}>
                <Button onClick={view.edit(item)}>编辑</Button>
                <DeleteConfirm onClick={() => view.remove(item.id)}>
                    <Button type='danger'>删除</Button>
                </DeleteConfirm>
            </span>,
        },
    ];
}

class Prompts extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            loading: false,
            rows: [],
            data: Net.ToPagination([]),
            search: { keyword: '', active: '' },
            viewText: null,
        };
        this.editRef = React.createRef();
        this.viewRef = React.createRef();
    }
    componentDidMount() { this.onLoad(); }
    onLoad = () => {
        this.setState({ loading: true });
        Net.api.prompts.list().then(result => {
            const rows = result.success ? (result.data.prompts ?? []) : [];
            this.setState({ loading: false, rows }, () => this.applyFilter(this.state.rows, this.state.search));
        });
    };

    /** 筛选在前端做：提示词数量是个位数，接口一次给全量，无需往返。 */
    applyFilter = (all, search) => {
        const kw = String(search.keyword ?? '').trim().toLowerCase();
        const act = String(search.active ?? '');
        const list = (all ?? []).filter(p =>
            (!kw || String(p.name).toLowerCase().includes(kw) || String(p.content).toLowerCase().includes(kw))
            && (act === '' || String(!!p.isActive) === act));
        this.setState({ data: Net.ToPagination(list) });
    };
    onSearch = (data) => {
        const search = MergeSearch(data, this.state.search);
        this.setState({ search }, () => this.applyFilter(this.state.rows, search));
    };

    create = () => this.editRef.current.set({}, this.onLoad).show();
    edit = (item) => () => this.editRef.current.set(item, this.onLoad).show();
    toggle = (item) => {
        Net.api.prompts.update(item.id, { active: !item.isActive }).then(result => {
            if (result.success) {
                ToastUI.success(result.data.prompt?.isActive ? '已启用（其余提示词已自动停用）' : '已停用');
                this.onLoad();
            }
        });
    };
    remove = (id) => {
        Net.api.prompts.delete(id).then(result => {
            if (result.success) { ToastUI.success('已删除'); this.onLoad(); }
        });
    };

    render() {
        const { loading, data, search } = this.state;
        return <TablePage>
            <SearchBox onSearch={this.onSearch} initValues={search}>
                <Form.Input showClear field='keyword' label='关键字' style={{ width: 200 }} placeholder="名称或内容" />
                <Form.Select showClear field='active' label='启用状态' style={{ width: 130 }}
                    optionList={[{ label: '启用', value: 'true' }, { label: '停用', value: 'false' }]} />
                <SearchBox.Submit />
                <SearchBox.Actions>
                    <Button theme='solid' type='primary' onClick={this.create}>新增</Button>
                </SearchBox.Actions>
            </SearchBox>
            <DataTable loading={loading} rowKey='id' columns={columnsOf(this)} dataSource={data} />
            <EditModal width={720} title='提示词' ref={this.editRef} />
        </TablePage>;
    }
}

class EditModal extends UIFormModal {
    set = (data, callback) => {
        this.data = { ...(data || {}) };
        this.callback = callback;
        return this;
    };
    onSubmit = async (values) => {
        const body = { name: values.name, content: values.content };
        // 启用态只在列表切换；编辑不回传 active，避免把原有启用状态重置掉（互斥由后端保证）。
        const result = this.data.id
            ? await Net.api.prompts.update(this.data.id, body)
            : await Net.api.prompts.create({ ...body, active: !!values.active });
        if (result.success) {
            ToastUI.success('已保存');
            this.callback();
            this.hide();
        }
    };
    children() {
        return <>
            <Form.Input field='name' label='名称' style={{ width: '100%' }}
                rules={{ required: true, whitespace: true, message: '名称不能为空' }} />
            <Form.TextArea field='content' label='内容' rows={14} style={{ width: '100%' }}
                placeholder='作为系统提示注入的正文，例如：回答必须给出文件路径；禁止引入新依赖。'
                rules={{ required: true, whitespace: true, message: '内容不能为空' }} />
            <Typography.Paragraph type='tertiary' style={{ fontSize: 12, lineHeight: 1.7, marginBottom: 0 }}>
                {HINT}
            </Typography.Paragraph>
        </>;
    }
}

export default withRouter(Prompts);
