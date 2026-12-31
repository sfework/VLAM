import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Table, Tag, Switch, InputNumber, Input, ButtonGroup, Select, Typography, Tabs } from '@douyinfe/semi-ui';
import { ContentPage, ToastUI } from '../Common/Component';
import { loadTab, saveTab } from '../Common/Common';
import Net from '../Common/Net';

/**
 * 设置页（/api/settings）：按注册表元数据自动渲染控件——
 *   int/float → InputNumber；bool → Switch；string → Input；
 *   modelRef → 可搜索模型下拉（按分类取 /api/models，选项文案「提供商/模型名」，
 *   绑定值 `mdl_xxx:模型名`；后端解析时覆盖名优先，回退条目默认模型）。
 *
 * 描述文案写的是**实测取值依据**，不是泛泛说明——这些参数调错不会报错，
 * 只会让召回质量静默变差，所以界面上必须能直接看到为什么是这个值。
 */
class Settings extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            loading: true,
            items: [],
            groups: [],
            models: { llm: [], embedding: [], rerank: [] },
            edits: {},   // key -> 新值（未保存）
            saving: {},  // key -> 保存中
            showLocked: false, // 是否显示内部参数（默认隐藏，避免误改）
            // 当前分组页签：存浏览器会话，理由同会话页——保存会触发 onLoad→loading，
            // 整棵 Tabs 被卸载重建，非受控的 Tabs 必然跳回第一个页签。
            group: loadTab('settings', ''),
        };
    }
    componentDidMount() { this.onLoad(); }
    switchGroup = (key) => {
        this.setState({ group: key });
        saveTab('settings', key);
    };
    onLoad = () => {
        this.setState({ loading: true });
        Promise.all([
            Net.api.settings.list(),
            Net.api.models.list({ category: 'llm' }),
            Net.api.models.list({ category: 'embedding' }),
            Net.api.models.list({ category: 'rerank' }),
        ]).then(([s, llm, emb, rerank]) => {
            if (!s.success) { this.setState({ loading: false }); return; }
            this.setState({
                loading: false,
                items: s.data.items ?? [],
                groups: s.data.groups ?? [],
                models: {
                    llm: llm.success ? llm.data.models : [],
                    embedding: emb.success ? emb.data.models : [],
                    rerank: rerank.success ? rerank.data.models : [],
                },
                edits: {},
            });
        });
    };
    valueOf = (item) => item.key in this.state.edits ? this.state.edits[item.key] : item.value;
    onChange = (key, v) => this.setState(st => ({ edits: { ...st.edits, [key]: v } }));
    save = (item) => {
        const v = this.valueOf(item);
        this.setState(st => ({ saving: { ...st.saving, [item.key]: true } }));
        Net.api.settings.set(item.key, String(v)).then(result => {
            this.setState(st => ({ saving: { ...st.saving, [item.key]: false } }));
            if (result.success) {
                ToastUI.success(`${item.key} 已保存（热更新生效）`);
                this.onLoad();
            }
        });
    };
    reset = (item) => this.setState(st => {
        const e = { ...st.edits };
        delete e[item.key];
        return { edits: e };
    });
    renderValue = (item) => {
        const v = this.valueOf(item);
        switch (item.type) {
            case 'bool':
                // 注册表的 bool 以字符串存库，前端按 'true' 判定
                return <Switch checked={String(v) === 'true'} onChange={(c) => this.onChange(item.key, c ? 'true' : 'false')} />;
            case 'int':
            case 'float':
                return <InputNumber step={item.type === 'int' ? 1 : 0.01} value={Number(v)} min={item.min} max={item.max}
                    precision={item.type === 'int' ? 0 : undefined}
                    style={{ width: 180 }} onChange={(n) => this.onChange(item.key, n)} />;
            case 'modelRef': {
                // 提供商→模型展开：每个模型一个选项「提供商/模型」，值 `id:模型名`；
                // 与条目默认模型相同的那个写成纯 id（兼容存量绑定）。
                const list = this.state.models[item.modelCategory] || [];
                const opts = [];
                for (const m of list) {
                    const ms = (m.models && m.models.length) ? m.models : (m.model ? [m.model] : []);
                    if (!ms.length) { opts.push({ label: `${m.name}（无模型，请编辑补充）`, value: m.id, disabled: true }); continue; }
                    for (const name of ms) {
                        opts.push({ label: `${m.name}/${name}`, value: name === m.model ? m.id : `${m.id}:${name}` });
                    }
                }
                // 当前绑定值指向的模型不在清单里（条目清单后来变了）：补一个动态选项防回显丢失。
                const cur = String(v || '');
                if (cur && !opts.some(o => o.value === cur)) {
                    const i = cur.indexOf(':');
                    const pid = i < 0 ? cur : cur.slice(0, i);
                    const pname = (list.find(m => m.id === pid) || {}).name || pid;
                    opts.unshift({ label: `${pname}/${i < 0 ? '（默认）' : cur.slice(i + 1)}`, value: cur });
                }
                return <Select value={cur} optionList={opts} style={{ width: 350 }} search
                    // Semi 内置搜索是 label 前缀匹配；选项文案是「提供商/模型名」，
                    // 改为不区分大小写的包含匹配，搜任一段都能命中。
                    filter={(input, option) => String(option.label ?? '').toLowerCase()
                        .includes(String(input ?? '').toLowerCase())}
                    placeholder="未绑定" showClear onChange={(val) => this.onChange(item.key, val ?? '')} />;
            }
            default:
                return <Input value={v} style={{ width: 320 }} onChange={(val) => this.onChange(item.key, val)} />;
        }
    };
    render() {
        const columns = [
            {
                title: '设置项', dataIndex: 'title', width: 380,
                render: (title, item) => <div style={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>
                    <div>
                        <Typography.Text strong>{title || item.key}</Typography.Text>
                        {item.locked
                            ? <Tag size='small' color='grey' style={{ marginLeft: 6 }}>内部</Tag>
                            : null}
                    </div>
                    <div style={{ marginTop: 2 }}>
                        <Typography.Text type='tertiary' size='small'>
                            {item.locked ? `（不开放修改）${item.lockedReason ?? ''}` : item.description}
                        </Typography.Text>
                    </div>
                </div>,
            },
            {
                title: '类型', dataIndex: 'type', width: 90,
                render: (text, item) => <Tag size='small' color='grey'>
                    {item.type === 'modelRef' ? item.modelCategory : text}
                </Tag>,
            },
            { title: '默认值', dataIndex: 'defaultValue', width: 110, ellipsis: true },
            {
                title: '当前值', dataIndex: 'value', width: 380,
                // 锁定项只做只读展示：连控件都不渲染，避免看起来“能改但存不进去”
                render: (t, item) => item.locked
                    ? <Typography.Text type='tertiary' size='small'
                        style={{ fontFamily: 'var(--semi-font-family-code, monospace)' }}>
                        {String(item.value)}
                    </Typography.Text>
                    : this.renderValue(item),
            },
            {
                title: '操作', dataIndex: 'operate', width: 140,
                render: (t, item) => {
                    if (item.locked) {
                        return <Typography.Text type='tertiary' size='small'>—</Typography.Text>;
                    }
                    const dirty = item.key in this.state.edits && String(this.valueOf(item)) !== String(item.value);
                    return <ButtonGroup>
                        <Button theme='solid' type='primary' disabled={!dirty}
                            loading={!!this.state.saving[item.key]} onClick={() => this.save(item)}>保存</Button>
                        <Button disabled={!dirty} onClick={() => this.reset(item)}>还原</Button>
                    </ButtonGroup>;
                },
            },
        ];
        /**
         * 按分组分页签：设置项共 60+ 条，混在一张表里必须靠滚动找，
         * 而「我要调召回参数」和「我要配模型」是两个完全不同的场景。
         *
         * 页签 key 用 'group' 作为缺省值（而非 groups[0].id）：分组清单来自
         * 后端注册表，若某次改动调整了分组顺序，缺省值不该跟着漂移。
         */
        const groups = this.state.groups;
        const showLocked = this.state.showLocked;
        // 锁定项默认不进列表：它们改错只会让召回静默变差，不该出现在日常视野里
        const visible = (id) => this.state.items.filter(
            (i) => i.group === id && (showLocked || !i.locked),
        );
        const panes = groups.filter((g) => this.state.items.some((i) => i.group === g.id));
        const lockedTotal = this.state.items.filter((i) => i.locked).length;
        /**
         * 受控页签：存的分组若已不在当前注册表里（改名/删组），回落到第一个，
         * 否则 Tabs 会因为找不到 itemKey 而一片空白。
         */
        const activeGroup = panes.some((g) => g.id === this.state.group)
            ? this.state.group
            : (panes[0]?.id ?? '');
        /**
         * 布局：外层固定高度 + flex 列，滚动只发生在**表体内部**。
         *
         * 之前外层是 `overflow:auto`，内容把容器撑高（scrollHeight 远大于视口），
         * 结果是整页滚动——页签头和「显示内部参数」开关都会跟着滚出视野，
         * 调「每轮召回与装配」那 20+ 项时看不到自己在哪个页签。
         *
         * 关键在 `minHeight: 0`：flex 子项默认 `min-height:auto`，会被内容撑开，
         * 不给 0 的话下面所有 `flex:1 + overflow:auto` 都失效。
         */
        return <ContentPage loading={this.state.loading}
            style={{
                flex: 1, width: '100%', minHeight: 0,
                overflow: 'hidden',
                display: this.state.loading ? 'flex' : 'flex',
                flexDirection: 'column',
            }}>
            {!this.state.loading && <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, flex: '0 0 auto' }}>
                    <Switch size='small' checked={showLocked}
                        onChange={(v) => this.setState({ showLocked: v })} />
                    <Typography.Text size='small'>
                        显示内部参数（{lockedTotal} 项，不开放修改，仅供排查）
                    </Typography.Text>
                </div>
                <div style={{ flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                    <Tabs type='line' keepDOM={false} className='settingsTabs'
                        activeKey={activeGroup} onChange={this.switchGroup}>
                        {panes.map((g) => <Tabs.TabPane key={g.id} itemKey={g.id} tab={g.title}>
                            <div style={{ height: '100%', minHeight: 0, overflow: 'auto' }}>
                                <Table size='small' rowKey='key' columns={columns}
                                    dataSource={visible(g.id)} pagination={false} scroll={{ x: 1040 }} />
                            </div>
                        </Tabs.TabPane>)}
                    </Tabs>
                </div>
            </>}
        </ContentPage>;
    }
}

export default withRouter(Settings);
