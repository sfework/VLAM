import React from 'react';
import { withRouter, MergeSearch } from '@sfework/common';
import { Button, Form, Tag, ButtonGroup, Row, Col, Tabs, Input } from '@douyinfe/semi-ui';
import { TablePage, SearchBox, DataTable, UIFormModal, ToastUI, DeleteConfirm } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 模型页（/Models）：提供商条目。
 *
 * 一个条目 = 一份凭据 + 模型清单；具体用哪个模型在「设置 → 模型绑定」里选。
 * 清单两种录法（自动获取 / 手工输入）对应后端的 modelMode：
 *   auto   → 清单为 GET {url}/models 的全量结果，默认模型取首项；
 *   manual → 清单只有手输的那一个模型（提供商不支持 /models 时用）。
 * 绑定值格式 `mdl_xxx:模型名`，缺了模型名就会回退条目默认模型——实测踩过
 * 「配的是 deepseek、保存后变 qwen，延迟差 2.5 倍却看不出来」，故清单必须完整。
 *
 * 三个分类（llm / embedding / rerank）同构，其中 rerank 多一个「协议」字段：
 * 各家重排服务的请求/响应包装层不同（DashScope 服务化路径 vs 通用 /rerank），
 * 协议由条目承载，换供应商时不必改代码。
 */

const categoryOptions = [
    { label: 'LLM', value: 'llm' },
    { label: 'Embedding', value: 'embedding' },
    { label: 'Rerank', value: 'rerank' },
];

const providerOptions = [
    { label: 'DashScope 服务化路径（{base}/api/v1/services/rerank/...）', value: 'dashscope' },
    { label: '通用 /rerank（Cohere / Jina / 本地 vLLM）', value: 'openai' },
];

const categoryColors = { llm: 'purple', embedding: 'light-blue', rerank: 'light-green' };
const categoryLabels = { llm: 'LLM', embedding: 'Embedding', rerank: 'Rerank' };

function getTableColumns(view) {
    return [
        {
            title: '分类', dataIndex: 'category', width: 120,
            render: (text, item) => <Tag color={categoryColors[text] || 'grey'}>
                {categoryLabels[text] || text}
                {text === 'rerank' ? <span style={{ marginLeft: 4, opacity: 0.75 }}>
                    {item.provider === 'openai' ? '·api' : '·ds'}
                </span> : null}
            </Tag>,
        },
        { title: '名称', dataIndex: 'name', width: 180, ellipsis: true },
        { title: 'Base URL', dataIndex: 'url', ellipsis: true },
        {
            title: '默认模型', dataIndex: 'model', width: 200, ellipsis: true,
            render: (text, item) => text
                ? <span>{text}{item.models?.length > 1 ? <Tag size='small' style={{ marginLeft: 6 }}>+{item.models.length - 1}</Tag> : null}</span>
                : <Tag size='small' color='orange'>未指定</Tag>,
        },
        {
            title: '操作', dataIndex: 'operate', width: 168,
            // 被引用模型可编辑（下一调用即生效）；仅禁删除（防悬挂引用）。
            render: (text, item) => {
                const used = !!item.inUse;
                return <ButtonGroup>
                    <Button onClick={view.edit(item)}>编辑</Button>
                    <DeleteConfirm disabled={used} onClick={() => view.delete(item.id)}>
                        <Button type="danger" disabled={used}>删除</Button>
                    </DeleteConfirm>
                </ButtonGroup>;
            },
        },
    ];
}

class Models extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            loading: false,
            data: Net.ToPagination([]),
            search: Net.GetPaginationRequest(30),
        };
        this.editRef = React.createRef();
    }
    componentDidMount() { this.onLoad(); }
    onLoad = () => {
        this.setState({ loading: true });
        Net.api.models.list(this.state.search).then(result => {
            if (result.success) {
                this.setState({ data: Net.ToPagination(result.data.models), loading: false });
            } else {
                this.setState({ loading: false });
            }
        });
    };
    onSearch = (data) => {
        var search = MergeSearch(data, this.state.search);
        // 过滤交给服务端（名称/模型名模糊 + 分类），避免前端全量重算。
        this.setState({ search }, this.onLoad);
    };
    create = () => this.editRef.current.set({}, this.onLoad).show();
    edit = (item) => () => this.editRef.current.set(item, this.onLoad).show();
    delete = (id) => {
        Net.api.models.delete(id).then(result => {
            if (result.success) { ToastUI.success('删除成功'); this.onLoad(); }
        });
    };
    render() {
        return <TablePage>
            <SearchBox onSearch={this.onSearch} initValues={this.state.search}>
                <Form.Input showClear field='keyword' label='关键字' style={{ width: 180 }} placeholder="名称或模型名" />
                <Form.Select showClear field='category' label='分类' style={{ width: 160 }} optionList={categoryOptions} />
                <SearchBox.Submit />
                <SearchBox.Actions>
                    <Button theme='solid' type='primary' onClick={this.create}>新增</Button>
                </SearchBox.Actions>
            </SearchBox>
            <DataTable onPagination={this.onSearch} loading={this.state.loading}
                columns={getTableColumns(this)} dataSource={this.state.data} />
            <EditModal width={520} ref={this.editRef} />
        </TablePage>;
    }
}

/** 提供商编辑弹窗：分类编辑时锁死（改类等于换提供商，应走新建+重绑）。 */
class EditModal extends UIFormModal {
    constructor(props) {
        super(props);
        // 两种模式各自独立存态，切换页签不互污染；保存时按当前页签落对应清单。
        this.state = { ...this.state, modelMode: 'auto', autoList: [], manualModel: '', fetching: false, category: 'llm' };
    }
    set = (data, callback) => {
        this.data = { ...(data || {}) };
        this.callback = callback;
        const models = (data && data.models && data.models.length) ? data.models.map(String)
            : (data && data.model ? [String(data.model)] : []);
        // Rerank 条目通常是「一条凭据 + 一个模型」，清单不会自动拉取，默认落手工模式，
        // 否则打开编辑会看到一个空的自动清单、保存时又报清单为空。
        const fallbackMode = (data && data.category === 'rerank') ? 'manual' : 'auto';
        const mode = (data && data.modelMode) || (models.length === 1 ? 'manual' : fallbackMode);
        this.setState({
            modelMode: mode,
            autoList: mode === 'auto' ? [...models] : [],
            manualModel: mode === 'manual' ? (models[0] ?? '') : '',
            category: (data && data.category) || 'llm',
        });
        return this;
    };
    switchMode = (k) => this.setState({ modelMode: k });
    loadModels = () => {
        const v = this.form.current.formApi.getValues();
        if (!v.url) { ToastUI.warning('请先填写 Base URL'); return; }
        this.setState({ fetching: true });
        Net.api.models.fetchList(v.url, v.key || '').then(result => {
            this.setState({ fetching: false });
            if (result.success && result.data) {
                this.setState({ autoList: [...new Set(result.data.models)] });
                ToastUI.success(`读取到 ${result.data.count} 个可用模型（已全部记入清单）`);
            }
            // 失败提示由 Net 统一弹出，并引导转手工输入
        });
    };
    onSubmit = async (values) => {
        const isCreate = !this.data.id;
        const { modelMode, autoList, manualModel } = this.state;
        const nextList = modelMode === 'manual'
            ? (String(manualModel).trim() ? [String(manualModel).trim()] : [])
            : autoList;
        if (!nextList.length) { ToastUI.warning('模型清单为空：请读取模型或手工输入一个模型名'); return; }
        const payload = { ...values, models: nextList, model: nextList[0], modelMode };
        const result = isCreate
            ? await Net.api.models.create(payload)
            : await Net.api.models.update(this.data.id, payload);
        if (result.success) {
            ToastUI.success('保存成功！');
            this.callback();
            this.hide();
        }
    };
    children() {
        const lockCategory = !!this.data.id;
        // 协议字段只对 rerank 有意义；分类要在表单内实时联动，故用 state 跟踪而非读表单值
        //（读 formApi 不会触发重渲染，切分类后字段不会出现）。
        const isRerank = this.state.category === 'rerank';
        return <>
            <Row gutter={16}>
                <Col span={12}>
                    <Form.Select field='category' label='分类' style={{ width: '100%' }} optionList={categoryOptions}
                        disabled={lockCategory}
                        initValue={this.data.category}
                        onChange={(v) => this.setState({ category: v })}
                        extraText={lockCategory ? '编辑不可修改分类，如需换分类请新建模型' : undefined}
                        rules={{ required: true, message: '请选择分类' }} />
                </Col>
                <Col span={12}>
                    <Form.Input field='name' label='提供商名称' style={{ width: '100%' }}
                        rules={{ required: true, message: '名称不能为空' }} />
                </Col>
            </Row>
            {isRerank ? <Row gutter={16}>
                <Col span={24}>
                    <Form.Select field='provider' label='协议' style={{ width: '100%' }} optionList={providerOptions}
                        extraText='各家重排服务的请求/响应包装层不同，协议必须与供应商匹配：DashScope 系走服务化路径，Cohere / Jina / 本地 vLLM 走通用 /rerank。选错会调用失败（记录在召回诊断页），此时重排自动退回不重排而不报错。' />
                </Col>
            </Row> : null}
            <Form.Slot label='模型'>
                <Tabs activeKey={this.state.modelMode} onChange={this.switchMode}>
                    <Tabs.TabPane tab='自动获取' itemKey='auto'>
                        <div style={{ display: 'flex', gap: 8 }}>
                            <Input readonly style={{ flex: 1 }}
                                value={this.state.autoList.length ? `已获取 ${this.state.autoList.length} 个可用模型` : ''}
                                placeholder="点右侧「读取模型」拉取，读到的全部模型即清单" />
                            <Button theme='borderless' type='primary' loading={this.state.fetching}
                                onClick={this.loadModels}>读取模型</Button>
                        </div>
                    </Tabs.TabPane>
                    <Tabs.TabPane tab='手工输入' itemKey='manual'>
                        <Input value={this.state.manualModel} style={{ width: '100%' }}
                            placeholder="该提供商不支持 /models，手输它唯一支持的模型名（如 qwen3.7-text-rerank）"
                            onChange={(v) => this.setState({ manualModel: v })} />
                    </Tabs.TabPane>
                </Tabs>
            </Form.Slot>
            <Form.Input field='url' label='Base URL' style={{ width: '100%' }}
                placeholder={isRerank ? '如 https://cn-beijing.maas.qianwenaiapi.com（不含服务路径）' : '如 https://.../v1'}
                rules={{ required: true, message: 'Base URL 不能为空' }} />
            <Form.Input mode='password' field='key' label='密钥' style={{ width: '100%' }}
                extraText='部分本地提供商（如 Ollama）无需密钥，可留空。' />
        </>;
    }
}

export default withRouter(Models);
