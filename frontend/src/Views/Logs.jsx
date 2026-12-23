import React from 'react';
import { withRouter } from '@sfework/common';
import { Button, Typography, Spin, Tag } from '@douyinfe/semi-ui';
import { IconFile } from '@douyinfe/semi-icons';
import { TablePage, UIModal, ContentPage } from '../Common/Component';
import Net from '../Common/Net';

/**
 * 日志页（/api/logs）：按小时分片的日志浏览。
 *
 * 日志落在 data/Logs/{yyyy}/{MM}/{dd}/{HH}.txt。召回链路每次请求都会落一行
 * （含路由、候选数、冷却数、裁决状态、各环节耗时），这是复盘注入质量的第一手材料，
 * 因此这里保留「图标平铺 + 点击弹窗只读查看」的浏览方式：先按小时定位，再看具体请求。
 */

function formatSize(bytes) {
    if (bytes == null) return '-';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let v = bytes / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(1)} ${units[i]}`;
}

class Logs extends React.Component {
    constructor(props) {
        super(props);
        this.state = { loading: false, files: [], active: '' };
        this.viewRef = React.createRef();
    }
    componentDidMount() { this.onLoad(); }
    onLoad = () => {
        this.setState({ loading: true });
        Net.api.logs.list().then(result => {
            this.setState({ files: result.success ? (result.data.files ?? []) : [], loading: false });
        });
    };
    view = (file) => () => {
        this.setState({ active: file.file }, () => this.viewRef.current.open(file.file));
    };
    render() {
        const { files, loading, active } = this.state;
        return <TablePage>
            <div style={{ marginBottom: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
                <Button onClick={this.onLoad} loading={loading}>刷新列表</Button>
                <Typography.Text type='tertiary' size='small'>
                    共 {files.length} 个分片，按时间倒序
                </Typography.Text>
            </div>
            <ContentPage loading={loading} style={{ flex: 1, width: '100%', overflow: 'auto', padding: 0 }}>
                {!loading && files.length === 0 && <Typography.Text type='tertiary'>暂无日志文件</Typography.Text>}
                <div className='logGrid'>
                    {files.map(f => <div key={f.file} className='logTile'
                        title={`${f.file}\n大小：${formatSize(f.size)}\n修改：${new Date(f.mtime).toLocaleString()}`}
                        onClick={this.view(f)}
                        style={f.file === active ? { background: 'var(--semi-color-fill-1)' } : undefined}>
                        <IconFile size='extra-large' className='logTileIcon' />
                        <div className='logTileName'>{f.file.split('/').slice(-1)[0]}</div>
                    </div>)}
                </div>
            </ContentPage>
            <ViewModal ref={this.viewRef} height={560} width={960} footer='hideOk' title={active || '日志'} />
        </TablePage>;
    }
}

/** 日志查看弹窗：只读 pre 展示，不可编辑；仅「关闭」按钮。 */
class ViewModal extends UIModal {
    constructor(props) {
        super(props);
        this.state = { ...this.state, content: '', loading: false, total: 0 };
    }
    open = (file) => {
        this.file = file;
        this.setState({ content: '', loading: true, total: 0 });
        this.show();
    };
    onShow = () => {
        Net.api.logs.content(this.file, 800).then(result => {
            if (result.success) {
                this.setState({ content: (result.data.lines ?? []).join('\n'), total: result.data.total, loading: false });
            } else {
                this.setState({ loading: false });
            }
        });
    };
    children() {
        if (this.state.loading) return <div style={{ textAlign: 'center', padding: 40 }}><Spin size='large' /></div>;
        return <>
            <div style={{ marginBottom: 8 }}>
                <Tag size='small'>共 {this.state.total} 行，显示末 800 行</Tag>
            </div>
            <pre style={{
                margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                fontFamily: 'var(--semi-font-family-code, Consolas, monospace)', fontSize: 12, lineHeight: 1.6,
            }}>{this.state.content || '（空文件）'}</pre>
        </>;
    }
}

export default withRouter(Logs);
