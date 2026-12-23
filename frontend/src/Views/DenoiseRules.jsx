import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Form, Switch, Row, Col, Tag } from '@douyinfe/semi-ui';
import { TablePage, SearchBox, DataTable, UIFormModal, ToastUI, DeleteConfirm } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 降噪规则页（/DenoiseRules）。
 *
 * 规则按「起始标记 → 结束标记」整段删除客户端注入的包装块。
 * forward（转发通道）与 memory（记忆通道）独立开关，因为有些块需要转发给上游
 * 但会污染检索（如 <system_reminder>），有些相反。
 */

/** 通道标签：用 flex + gap 保证多个标签之间有稳定间距（直接并列会贴在一起）。 */
function ChannelTags({ rule }) {
    const tags = [];
    if (rule.applyForward) tags.push(<Tag key='f' size='small'>转发</Tag>);
    if (rule.applyMemory) tags.push(<Tag key='m' size='small' color='light-blue'>记忆</Tag>);
    if (!tags.length) return <span style={{ opacity: 0.5 }}>—</span>;
    return <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'nowrap' }}>{tags}</div>;
}

function getTableColumns(view) {
    return [
        {
            title: '启用', dataIndex: 'enabled', width: 80,
            render: (text, item) => <Switch checked={!!text} onChange={() => view.toggle(item)} />,
        },
        {
            // 起止标记不给固定宽度：让它们吃掉多余空间。
            // 否则 Semi 会把富余宽度按比例摊给所有列，操作列被撑宽后
            // 按钮与列右缘之间就会重新出现空白。
            title: '起始标记', dataIndex: 'startText', ellipsis: true,
            render: (t) => <code style={{ fontSize: 12 }}>{t}</code>,
        },
        {
            title: '结束标记', dataIndex: 'endText', ellipsis: true,
            render: (t) => <code style={{ fontSize: 12 }}>{t}</code>,
        },
        {
            title: '通道', dataIndex: 'applyForward', width: 150,
            render: (t, item) => <ChannelTags rule={item} />,
        },
        {
            title: '抽取', dataIndex: 'extract', width: 90,
            render: (t) => t ? <Tag size='small' color='purple'>抽取</Tag> : <span style={{ opacity: 0.5 }}>—</span>,
        },
        {
            /**
             * 144 = 编辑 52 + 间距 8 + 删除 52 + 单元格左右内边距 32。
             * 不用 fixed:'right'：Semi 给固定列画 1px 分隔线（border-left），
             * 表宽不足时不需要横向滚动，那道线只会显得像多余的分割。
             */
            title: '操作', dataIndex: 'operate', width: 144, align: 'right',
            render: (text, item) => <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <Button onClick={view.edit(item)}>编辑</Button>
                <DeleteConfirm onClick={() => view.delete(item.id)}>
                    <Button type="danger">删除</Button>
                </DeleteConfirm>
            </div>,
        },
    ];
}

class DenoiseRules extends React.Component {
    constructor(props) {
        super(props);
        this.state = { loading: false, data: Net.ToPagination([]), keyword: '' };
        this.editRef = React.createRef();
    }
    componentDidMount() { this.onLoad(); }
    onLoad = () => {
        this.setState({ loading: true });
        Net.api.denoise.list().then(result => {
            if (result.success) {
                this.all = result.data.rules ?? [];
                this.setState({ loading: false }, this.applyFilter);
            } else {
                this.setState({ loading: false });
            }
        });
    };
    /**
     * 关键字过滤在前端做：规则总数是个位数、且 list() 在服务端是按引用缓存的
     * （网关每请求读两次，不能为搜索加索引查询）。搜索范围覆盖起止标记与通道标记。
     */
    applyFilter = () => {
        const kw = String(this.state.keyword ?? '').trim().toLowerCase();
        const all = this.all ?? [];
        const rules = kw
            ? all.filter((r) => [
                r.startText, r.endText,
                r.applyForward ? '转发' : '', r.applyMemory ? '记忆' : '',
                r.extract ? '抽取' : '', r.enabled ? '启用' : '停用',
            ].join(' ').toLowerCase().includes(kw))
            : all;
        this.setState({ data: Net.ToPagination(rules) });
    };
    onSearch = (data) => {
        this.setState({ keyword: String(data?.keyword ?? '') }, this.applyFilter);
    };
    create = () => this.editRef.current.set({}, this.onLoad).show();
    edit = (item) => () => this.editRef.current.set(item, this.onLoad).show();
    toggle = (item) => {
        Net.api.denoise.update(item.id, { enabled: !item.enabled }).then(result => {
            if (result.success) { ToastUI.success(result.data.rule.enabled ? '已启用' : '已停用'); this.onLoad(); }
        });
    };
    delete = (id) => {
        Net.api.denoise.delete(id).then(result => {
            if (result.success) { ToastUI.success('删除成功'); this.onLoad(); }
        });
    };
    render() {
        return <TablePage>
            <SearchBox onSearch={this.onSearch} initValues={{ keyword: this.state.keyword }}>
                <Form.Input showClear field='keyword' label='关键字' style={{ width: 240 }}
                    placeholder="起始/结束标记，或 转发 / 记忆 / 抽取 / 启用" />
                <SearchBox.Submit loading={this.state.loading} />
                <SearchBox.Actions>
                    <Button theme='solid' type='primary' onClick={this.create}>新增</Button>
                </SearchBox.Actions>
            </SearchBox>
            <DataTable loading={this.state.loading}
                columns={getTableColumns(this)} dataSource={this.state.data} />
            <EditModal width={600} ref={this.editRef} />
        </TablePage>;
    }
}

class EditModal extends UIFormModal {
    set = (data, callback) => {
        // 新增时的默认值：两条通道都开、启用、不抽取
        this.data = data && data.id
            ? { ...data }
            : { applyForward: true, applyMemory: true, enabled: true, extract: false, ...(data || {}) };
        this.callback = callback;
        return this;
    };
    onSubmit = async (values) => {
        const body = {
            startText: values.startText ?? '',
            endText: values.endText ?? '',
            extract: !!values.extract,
            applyForward: !!values.applyForward,
            applyMemory: !!values.applyMemory,
            enabled: !!values.enabled,
        };
        const result = this.data.id
            ? await Net.api.denoise.update(this.data.id, body)
            : await Net.api.denoise.create(body);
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
                    <Form.Input field='startText' label='起始标记' style={{ width: '100%' }}
                        placeholder='如 <system_reminder>'
                        rules={[{ required: true, whitespace: true, message: '起始标记不能为空' }]} />
                </Col>
            </Row>
            <Row gutter={16}>
                <Col span={24}>
                    <Form.Input field='endText' label='结束标记' style={{ width: '100%' }}
                        placeholder='如 </system_reminder>'
                        rules={[{ required: true, whitespace: true, message: '结束标记不能为空' }]} />
                </Col>
            </Row>
            <Row gutter={16}>
                <Col span={6}>
                    <Form.Slot label='启用'>
                        <Form.Switch field='enabled' />
                    </Form.Slot>
                </Col>
                <Col span={6}>
                    <Form.Slot label='转发通道'>
                        <Form.Switch field='applyForward' />
                    </Form.Slot>
                </Col>
                <Col span={6}>
                    <Form.Slot label='记忆通道'>
                        <Form.Switch field='applyMemory' />
                    </Form.Slot>
                </Col>
                <Col span={6}>
                    <Form.Slot label='抽取'>
                        <Form.Switch field='extract' />
                    </Form.Slot>
                </Col>
            </Row>
            <div style={{ color: 'var(--semi-color-text-2)', fontSize: 12, lineHeight: 1.7 }}>
                转发通道影响发给上游的内容；记忆通道影响用于检索与提取的文本，两者独立。
                「抽取」表示该块内容会被单独提取（而非整段丢弃）。
            </div>
        </>;
    }
}

export default withRouter(DenoiseRules);
