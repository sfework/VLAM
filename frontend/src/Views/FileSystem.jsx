import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Select, Typography, Tag, List, Tree, Modal, TextArea, Empty as SemiEmpty } from '@douyinfe/semi-ui';
import { IconFolder, IconFolderOpen, IconFile } from '@douyinfe/semi-icons';
import { ContentPage, ToastUI, ModalCloseButton } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 文件系统页（/FileSystem）：左侧目录树 + 右侧条目列表 + 详情弹窗。
 *
 * 每个节点都有三层：L0 摘要（检索打在这一层）/ L1 概览（预算不足时替代正文）/ L2 全文。
 * 列表默认展示 L0——排查「为什么这条没被召回」时，最常看的就是 L0 是否写对了；
 * 而 L0 是异步生成的，队列积压时也能看出来（摘要为空或仅程序化截断）。
 *
 * 树一次取全量目录（`dirsOnly`），而不是逐层懒加载：
 * 只有拿全才能判断「哪些目录是最底层目录」，进而在选中时直接把内容显示到右侧。
 */
class FileSystem extends React.Component {
    constructor(props) {
        super(props);
        this.state = {
            projects: [],
            projectId: '',
            loading: false,
            // 目录树：uri → 子目录，用于构建 Tree 的 treeData
            dirMap: {},
            treeData: [],
            expandedKeys: [],
            selectedUri: '',
            // 右侧列表
            entries: [],
            listLoading: false,
            // 详情弹窗
            detail: null,
            detailLoading: false,
            level: 0,
            content: '',
            savedContent: '',
            saving: false,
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
    rootUri = (projectId) => `vlam://projects/${projectId}/`;

    selectProject = (projectId) => {
        this.setState({
            projectId, dirMap: {}, treeData: [], expandedKeys: [],
            selectedUri: '', entries: [], detail: null,
        }, () => this.loadTree(projectId));
    };

    /** 一次取全量目录，构建 Tree 需要的嵌套结构。 */
    loadTree = (projectId) => {
        const root = this.rootUri(projectId);
        this.setState({ loading: true });
        Net.api.fs.ls(root, { recursive: true, dirsOnly: true }).then(result => {
            if (!result.success) return this.setState({ loading: false });
            const all = result.data.entries ?? [];
            // 按父目录分组：uri 去掉末尾 / 再截到最后一个 /
            const dirMap = {};
            for (const e of all) {
                const parent = e.uri.replace(/\/+$/, '').split('/').slice(0, -1).join('/') + '/';
                (dirMap[parent] ??= []).push(e);
            }
            const build = (uri) => (dirMap[uri] ?? []).map(e => ({
                key: e.uri,
                label: e.name,
                value: e.uri,
                // 没有子目录 → 最底层目录，不显示展开箭头
                isLeaf: !(dirMap[e.uri]?.length),
                ...(dirMap[e.uri]?.length ? { children: build(e.uri) } : {}),
            }));
            const treeData = [{
                key: root,
                label: projectId,
                value: root,
                children: build(root),
            }];
            // 默认只展开根：一次全展开会让几百个目录节点挤满 320px 的树，
            // 反而看不清结构。
            this.setState({ loading: false, dirMap, treeData, expandedKeys: [root] });
        });
    };

    /** 选中树节点：目录 → 右侧列内容；文件（不会出现在树里）走弹窗。 */
    onSelectNode = (selectedKey) => {
        const uri = String(selectedKey ?? '');
        if (!uri) return;
        this.setState({ selectedUri: uri, detail: null }, () => this.loadEntries(uri));
    };

    loadEntries = (uri) => {
        this.setState({ listLoading: true });
        Net.api.fs.ls(uri).then(result => {
            this.setState({
                listLoading: false,
                entries: result.success ? (result.data.entries ?? []) : [],
            });
        });
    };

    /** 点击列表条目 → 详情弹窗（目录读 L1 概览，文件默认读 L0）。 */
    openDetail = (entry) => {
        const level = entry.isDir ? 1 : 0;
        this.setState({ detailLoading: true, detail: entry, level, content: '', savedContent: '' });
        Net.api.fs.read(entry.uri, level).then(result => {
            if (!result.success) return this.setState({ detailLoading: false });
            this.setState({
                detailLoading: false,
                content: result.data.text ?? '',
                savedContent: level === 2 ? (result.data.text ?? '') : '',
            });
        });
    };

    switchLevel = (level) => {
        const { detail } = this.state;
        if (!detail || detail.isDir) return;
        this.setState({ detailLoading: true, level });
        Net.api.fs.read(detail.uri, level).then(result => {
            if (!result.success) return this.setState({ detailLoading: false });
            this.setState({
                detailLoading: false,
                content: result.data.text ?? '',
                savedContent: level === 2 ? (result.data.text ?? '') : '',
            });
        });
    };

    save = () => {
        const { detail, content } = this.state;
        if (!detail) return;
        this.setState({ saving: true });
        Net.api.fs.write(detail.uri, content).then(result => {
            this.setState({ saving: false });
            if (result.success) {
                ToastUI.success('已保存，L0/L1 将异步重算');
                this.setState({ savedContent: content });
                this.loadEntries(this.state.selectedUri);
            }
        });
    };

    reindex = () => {
        const uri = this.state.selectedUri || this.rootUri(this.state.projectId);
        if (!uri) return;
        this.setState({ loading: true });
        Net.api.fs.reindex(uri).then(result => {
            this.setState({ loading: false });
            if (result.success) ToastUI.success(`已入队重建 ${result.data.queued} 个节点的摘要与索引`);
        });
    };

    render() {
        const { projects, projectId, loading, treeData, expandedKeys, selectedUri, entries, listLoading } = this.state;
        /**
         * 布局：外层固定高度 + flex 列（与记忆页同一套做法）。
         *
         * 关键仍是 `minHeight: 0`：flex 子项默认 `min-height:auto` 会被内容撑开，
         * 导致下面所有 `flex:1 + overflow:auto` 失效、两侧内容顶出视口。
         */
        return <ContentPage loading={loading}
            style={{
                flex: 1, width: '100%', minWidth: 0, minHeight: 0,
                overflow: 'hidden', display: 'flex', flexDirection: 'column',
                alignItems: loading ? 'center' : 'stretch',
                justifyContent: loading ? 'center' : 'flex-start',
            }}>
            {!projectId
                ? <SemiEmpty title="尚无项目" description="先给网关发一轮对话，或在项目页手工登记" />
                : <>
                    {/* 项目选择区：保持原样，仅去掉「当前位置」一行 */}
                    <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', flex: 'none' }}>
                        <Select value={projectId} style={{ width: 280 }} placeholder="暂无项目"
                            optionList={projects.map(p => ({ label: p.name, value: p.id }))}
                            onChange={this.selectProject} />
                        <Button onClick={() => this.loadTree(projectId)}>刷新</Button>
                        <Button onClick={this.reindex} disabled={!selectedUri}>重建索引</Button>
                    </div>

                    {/* 左右两栏：都要 minWidth/minHeight:0，否则列表的 long-abstract 会把整行撑宽 */}
                    <div style={{ display: 'flex', gap: 14, flex: 1, minHeight: 0, minWidth: 0 }}>
                        {/* 左侧：目录树。labelEllipsis 让超长名称单行省略而不是换行堆高 */}
                        <div className='fsTree' style={{ width: 320, flex: 'none', minHeight: 0 }}>
                            <Tree
                                treeData={treeData}
                                value={selectedUri}
                                expandedKeys={expandedKeys}
                                onExpand={(keys) => this.setState({ expandedKeys: keys ?? [] })}
                                onSelect={this.onSelectNode}
                                showFilter
                                filterTreeNode
                                labelEllipsis
                                emptyContent={<SemiEmpty title="暂无目录" />}
                            />
                        </div>

                        {/* 右侧：当前目录的条目列表 */}
                        <div className='fsList' style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
                            <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--semi-color-border)', flex: 'none' }}>
                                <Typography.Text type='tertiary' size='small' style={{ fontFamily: 'var(--semi-font-family-code, monospace)' }}>
                                    {selectedUri || '请在左侧选择目录'}
                                </Typography.Text>
                            </div>
                            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                                {!selectedUri
                                    ? <SemiEmpty title="请选择左侧目录" description="选中目录后在此列出其下条目" />
                                    : <List
                                        loading={listLoading}
                                        dataSource={entries}
                                        split
                                        emptyContent={<SemiEmpty title="该目录为空" />}
                                        renderItem={(e) => <EntryItem entry={e} onClick={() => this.openDetail(e)} />}
                                    />}
                            </div>
                        </div>
                    </div>
                </>}

            <EntryModal
                detail={this.state.detail}
                loading={this.state.detailLoading}
                level={this.state.level}
                content={this.state.content}
                dirty={this.state.level === 2 && this.state.content !== this.state.savedContent}
                saving={this.state.saving}
                onLevel={this.switchLevel}
                onChange={(v) => this.setState({ content: v })}
                onSave={this.save}
                onClose={() => this.setState({ detail: null })}
            />
        </ContentPage>;
    }
}

/**
 * 列表条目：名称 + 大小/子项数 + L0 摘要（两者都单行省略，悬停看全文，点开弹窗看完整内容）。
 *
 * 大小/条数 tag 用绝对定位钉在条目右上角，而不是排在名称那一行的末尾：
 * 之前它跟着 flex 行走，窄面板下超长名称（实测 64 位会话键）会把行撑到条目宽度之外
 * （strong 实测 516px / 条目 210px），tag 只是靠绘制顺序盖在文字上面，位置并不稳定。
 * 改成 absolute 后名称行预留右侧空位（META_GUTTER），两者再也不会互相挤压。
 */
const META_GUTTER = 68;

function EntryItem({ entry, onClick }) {
    const meta = entry.isDir ? `${entry.count ?? 0} 项` : formatSize(entry.size);
    return <List.Item
        onClick={onClick}
        style={{ cursor: 'pointer', paddingLeft: 16, paddingRight: 16 }}
        main={(
            <div style={{ position: 'relative', minWidth: 0, width: '100%', maxWidth: '100%' }}>
                <Tag size='small' color={entry.isDir ? 'light-blue' : 'grey'}
                    style={{ position: 'absolute', top: 0, right: 0 }}>
                    {meta}
                </Tag>
                <div style={{
                    display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4,
                    minWidth: 0, paddingRight: META_GUTTER,
                }}>
                    {entry.isDir ? <IconFolder /> : <IconFile />}
                    {/* 名称必须包一层块级容器：Typography.Text 渲染成 inline 的 <strong>，
                        直接给它 flex:1/minWidth:0 不生效，超长名会按 2250px 撑破面板。 */}
                    <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                        <Typography.Text strong ellipsis={{ showTooltip: true }} style={{ display: 'block' }}>
                            {entry.name}
                        </Typography.Text>
                    </div>
                </div>
                {/* 摘要同样包一层块级容器：inline 元素上的 overflow/text-overflow 不生效 */}
                <div style={{ minWidth: 0, overflow: 'hidden' }}>
                    <Typography.Text type='tertiary' size='small'
                        ellipsis={{ showTooltip: true }} style={{ display: 'block' }}>
                        {entry.abstract || (entry.isDir ? '（目录无摘要）' : '（无摘要，语义队列可能积压）')}
                    </Typography.Text>
                </div>
            </div>
        )}
    />;
}

/**
 * 条目详情弹窗：只读展示 L0/L1/L2。
 *
 * 与日志查看弹窗同一套规格（单个「关闭」按钮、正文自管滚动）；
 * 唯一的额外能力是文件可切到 L2 并就地编辑——摘要不对时可直接改正文。
 */
function EntryModal({ detail, loading, level, content, dirty, saving, onLevel, onChange, onSave, onClose }) {
    if (!detail) return null;
    const editable = !detail.isDir;
    return <Modal title={detail.name} visible width={960} centered
        footer={<ModalCloseButton onClose={onClose} />} onCancel={onClose} closeOnEsc>
        <div style={{ marginBottom: 10, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <Typography.Text type='tertiary' size='small' style={{ fontFamily: 'var(--semi-font-family-code, monospace)' }}>
                {detail.uri}
            </Typography.Text>
            <Tag size='small'>{detail.isDir ? '目录' : formatSize(detail.size)}</Tag>
        </div>
        {editable
            ? <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                {[{ v: 0, label: 'L0 摘要' }, { v: 1, label: 'L1 概览' }, { v: 2, label: 'L2 全文' }].map(o =>
                    <Button key={o.v} size='small' type={level === o.v ? 'primary' : 'tertiary'}
                        theme={level === o.v ? 'solid' : 'light'}
                        onClick={() => onLevel(o.v)}>{o.label}</Button>)}
            </div>
            : null}
        {/*
         * 三个层级共用一个固定高度的 TextArea：
         * 切换 L0/L1/L2 只换内容、不换容器，弹窗高度才不会跳。
         * L0/L1 是系统生成的摘要，只读；只有 L2 可编辑。
         */}
        <TextArea
            value={content}
            readonly={level !== 2 || !editable}
            rows={18}
            placeholder={loading ? '加载中…' : '（无内容）'}
            onChange={(v) => onChange(v)}
            style={{
                fontFamily: 'var(--semi-font-family-code, monospace)',
                fontSize: 12,
                height: 'calc(100vh - 340px)',
                minHeight: 240,
                resize: 'none',
            }}
        />
        {loading
            ? <Typography.Text type='tertiary' size='small' style={{ display: 'block', marginTop: 8 }}>加载中…</Typography.Text>
            : null}
        {editable && level === 2
            ? <Button theme='solid' type='primary' style={{ marginTop: 12 }}
                disabled={!dirty} loading={saving} onClick={onSave}>
                {dirty ? '保存（写入 L2）' : '无改动'}
            </Button>
            : editable
                ? <Typography.Text type='tertiary' size='small' style={{ display: 'block', marginTop: 10 }}>
                    摘要由系统生成（只读）。编辑正文请切到 L2，保存后系统会异步重算 L0/L1。
                </Typography.Text>
                : null}
    </Modal>;
}

function formatSize(n) {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export default withRouter(FileSystem);
