import React from 'react';
import { Button, Form, Table, Pagination, Toast, Dropdown, SplitButtonGroup, Spin, Modal, Popconfirm } from '@douyinfe/semi-ui';
import { IconTreeTriangleDown } from '@douyinfe/semi-icons';
import { getGuid } from '@sfework/common';

/**
 * 通用组件套件（class 组件写法）。
 * 与 @sfework/common 的分页模型（PaginationModel）直接对接：DataTable 吃
 * dataSource={list,totalCount,page,pageSize}，onPagination 回传 {page,pageSize}。
 */

class SearchBox extends React.Component {
    constructor(props) {
        super(props);
        this.form = React.createRef();
    }
    onSearch = (data) => {
        if (data == null) data = {};
        if (this.props.onSearch) {
            data.page = 1;
            delete data.pageSize;
            this.props.onSearch(data);
        }
    };
    reset = () => this.form.current.formApi.reset();
    getValues = () => this.form.current.formApi.getValues();
    setValues = (values) => this.form.current.formApi.setValues(values, { isOverride: true });
    render() {
        return <Form allowEmpty autoComplete={'off'} ref={this.form} className="searchBox" style={this.props.style}
            initValues={this.props.initValues} layout='horizontal' labelPosition='left' onSubmit={this.onSearch}>
            {this.props.children}
        </Form>;
    }
}
SearchBox.Submit = function (props) {
    return <div>
        <Button loading={props.loading} theme='solid' type="warning" htmlType="submit" block>搜索</Button>
    </div>
}
SearchBox.Actions = function (props) {
    return <div className='right'>{props.children}</div>;
};

/** 自适应表体高度：监听容器尺寸变化，设置 .semi-table-body 的 maxHeight（表头固定、表体滚动）。 */
class BaseDataTable extends React.Component {
    constructor(props) {
        super(props);
        this.state = { selectedRowKeys: [], page: 1, pageSize: 30 };
        this.id = getGuid();
        this.rootRef = React.createRef();
    }
    componentDidMount() {
        var wrap = this.rootRef.current ? this.rootRef.current.parentNode : null;
        if (wrap && typeof ResizeObserver !== 'undefined') {
            this.observer = new ResizeObserver(() => this.calcHeight());
            this.observer.observe(wrap);
        } else {
            window.addEventListener('resize', this.calcHeight);
        }
        this.raf = requestAnimationFrame(this.calcHeight);
    }
    componentDidUpdate() {
        // 不再以「有没有数据」为条件：数据从有到无、分页出现/消失都会改变可用高度
        this.calcHeight();
    }
    componentWillUnmount() {
        if (this.observer) { this.observer.disconnect(); this.observer = null; }
        window.removeEventListener('resize', this.calcHeight);
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    }
    /**
     * 自适应表体高度：按**实际布局**测量，不用魔数。
     *
     * 旧实现是 `fh = 30 + 40` 再累加兄弟元素，两个问题：
     *   1. 表头真实高度 38px、分页是 32px + margin-top 14px，30/40 两个常量都对不上；
     *   2. 分页本就在兄弟循环里被减过一次，再固定加 40 就是**重复扣减**。
     *
     * 现在改为：以**最近的 flex 祖先的可用高度**为基准，逐层扣减
     *   - 表格到该祖先之间所有中间容器的 padding/border
     *   - 除表格外的兄弟占位
     *   - 表格自身外边距 + 表头实测高度
     * 中间层 padding 必须算：记忆页的 .semi-tabs-content 有 5px 上下 padding，
     * 只测直接父级会漏掉它（实测残留 5px 空白）。
     *
     * 同时设 minHeight：保证数据少时表体也撑满、分页固定贴底。
     */
    calcHeight = () => {
        var ele = document.getElementById(this.id);
        if (!ele || !ele.parentNode) return;
        var parent = ele.parentNode;
        var pcs = window.getComputedStyle(parent);
        // clientHeight 含 padding，先换算成内容区高度
        var avail = parent.clientHeight
            - (parseFloat(pcs.paddingTop) || 0)
            - (parseFloat(pcs.paddingBottom) || 0);

        // 扣掉除自己之外的兄弟占位（分页条、工具栏等）
        for (var i = 0; i < parent.children.length; i++) {
            var sib = parent.children[i];
            if (sib === ele) continue;
            var scs = window.getComputedStyle(sib);
            if (scs.display === 'none' || scs.position === 'absolute' || scs.position === 'fixed') continue;
            avail -= sib.offsetHeight + (parseFloat(scs.marginTop) || 0) + (parseFloat(scs.marginBottom) || 0);
        }

        var ecs = window.getComputedStyle(ele);
        avail -= (parseFloat(ecs.marginTop) || 0) + (parseFloat(ecs.marginBottom) || 0);

        var thead = ele.querySelector('.semi-table-thead');
        if (thead) avail -= thead.offsetHeight;

        var body = ele.querySelector('.semi-table-body');
        if (!body) return;
        var next = avail > 20 ? Math.floor(avail) : 200;
        // 值没变就不写：否则每次 componentDidUpdate 都改 style → 触发重渲染 → 无限循环
        if (this.lastBodyHeight === next) return;
        this.lastBodyHeight = next;
        body.style.maxHeight = next + 'px';
        body.style.minHeight = avail > 20 ? next + 'px' : '';
    };
    onChange = (page, pageSize) => {
        // 先本地翻页（后端一次给全量），再通知外部——外部多用于关键字过滤，不需要重取。
        this.setState({ page, pageSize });
        if (this.props.onPagination) this.props.onPagination({ page, pageSize });
    };
    render() {
        const ds = this.props.dataSource || { list: [], totalCount: 0, page: 1, pageSize: 30 };
        // 列宽合计作为最小横向宽度：把 scroll.x 写死会导致宽表被挤压，
        // 本该占满剩余宽度的弹性列会塌缩到 0，列直接看不见。
        var minW = (this.props.columns || []).reduce((sum, c) => sum + (Number(c.width) || 0), 0);
        if (this.props.minWidth) minW = Math.max(minW, this.props.minWidth);
        const scroll = this.props.scroll || { y: 300, x: Math.max(600, minW + 160) };
        // 客户端分页：接口全量返回，按当前页码切片（外部传 pageSize=0 可关闭）
        const full = ds.list || [];
        const pageSize = ds.pageSize > 0 ? ds.pageSize : full.length || 1;
        const totalPage = Math.max(1, Math.ceil(full.length / pageSize));
        const page = Math.min(Math.max(1, this.state.page), totalPage);
        const rows = full.slice((page - 1) * pageSize, page * pageSize);
        const rowSelection = {
            onChange: (selectedRowKeys, selectedRows) => {
                this.setState({ selectedRowKeys: (selectedRows || []).map(c => c.id) }, () => {
                    if (this.props.onSelect) this.props.onSelect(this.state.selectedRowKeys);
                });
            },
            selectedRowKeys: this.state.selectedRowKeys,
            fixed: this.props.columns.some(c => c.fixed === true),
        };
        return <>
            <div className={this.props.className ? `table_list ${this.props.className}` : 'table_list'} id={this.id}>
                <Table onRow={this.props.onRow} rowSelection={this.props.onSelect ? rowSelection : undefined}
                    scroll={scroll} rowKey={this.props.rowKey ?? 'id'} loading={this.props.loading}
                    size="small" columns={this.props.columns} dataSource={rows} pagination={false} />
            </div>
            {/* 空数据也渲染分页条：calcHeight 靠它维持「表格 + 分页」两段结构，
                否则数据从有到无时表体会吃掉分页空间、页面跳动。 */}
            <div className="pagination" style={full.length ? undefined : { visibility: 'hidden' }}>
                <Button disabled theme='outline' type='tertiary'>共计：{full.length}</Button>
                <Pagination total={full.length || 1} currentPage={page} pageSize={pageSize}
                    onChange={this.onChange} showSizeChanger pageSizeOpts={[30, 50, 80, 90, 200]} />
            </div>
        </>;
    }
}

/** 完整表格页（配 TablePage 使用，含分页）。 */
class DataTable extends BaseDataTable {
    render() { return super.render(); }
}

class TablePage extends React.Component {
    render() {
        return <div className={this.props.mode === 'simple' ? 'TablePage simple' : 'TablePage'} style={this.props.style}>{this.props.children}</div>;
    }
}

class SimpleTablePage extends React.Component {
    render() {
        var style = {};
        if (this.props.height) style.height = this.props.height;
        if (this.props.flex) { style.flex = 1; style.minHeight = 0; }
        return <div className='TablePage simple' style={style}>{this.props.children}</div>;
    }
}

/** flex 自适应列表：自带 flex 布局，父级为 flex 时伸展撑满。 */
class SimpleDataTable extends React.Component {
    render() {
        return <div style={{ width: '100%', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            <DataTable {...this.props} />
        </div>;
    }
}

class ContentPage extends React.Component {
    render() {
        return <div className={this.props.loading ? 'ContentPage loading' : 'ContentPage'} style={this.props.style}>
            {this.props.loading ? <Spin size="large" /> : this.props.children}
        </div>;
    }
}

class DropdownButton extends React.Component {
    constructor(props) {
        super(props);
        this.state = { show: false };
    }
    onSwitch = () => this.setState({ show: true });
    getStyle = () => this.state.show
        ? { background: this.props.theme == 'light' ? 'var(--semi-color-fill-1)' : 'var(--semi-color-primary-hover)', padding: '8px 4px' }
        : { padding: '8px 4px' };
    render() {
        return <SplitButtonGroup>
            <Button className='ClearRound' onClick={this.props.onClick} theme={this.props.theme ?? "solid"} type={this.props.type ?? "primary"}>{this.props.text}</Button>
            <Dropdown clickToHide={true} menu={this.props.menu} onVisibleChange={this.onSwitch} trigger="click" position="bottomRight">
                <span><Button style={this.getStyle()} theme={this.props.theme ?? "solid"} type={this.props.type ?? "primary"} icon={<IconTreeTriangleDown />}></Button></span>
            </Dropdown>
        </SplitButtonGroup>;
    }
}

class UIModal extends React.Component {
    constructor(props) {
        super(props);
        this.state = { show: false, confirmLoading: false };
        this.bodyStyle = {};
        if (this.props.height) this.bodyStyle = { overflow: 'auto', height: this.props.height };
    }
    show = () => this.setState({ show: true }, this.onShow);
    onShow = () => { };
    hide = () => this.setState({ show: false }, () => { if (this.onHidden) this.onHidden(); });
    onOk = () => {
        if (this.onSubmit) {
            this.setState({ confirmLoading: true }, () => {
                Promise.resolve(this.onSubmit()).then(() => this.setState({ confirmLoading: false }));
            });
        }
    };
    getFooter() {
        if (this.props.footer === 'hide') return <></>;
        if (this.props.footer === 'hideOk') return <ModalCloseButton onClose={() => this.hide()} />;
        if (this.props.footer) return this.props.footer;
        return <>
            <Button theme='solid' type='primary' onClick={() => this.onOk()}>确认</Button>
            <Button onClick={() => this.hide()}>取消</Button>
        </>;
    }
    render() {
        return <Modal footer={this.getFooter()} fullScreen={this.props.fullScreen} bodyStyle={this.bodyStyle}
            title={this.props.title ?? '编辑'} width={this.props.width ?? 360} confirmLoading={this.state.confirmLoading}
            centered visible={this.state.show} onCancel={this.hide}>
            {this.children()}
        </Modal>;
    }
}

/** 表单弹窗基类：子类覆写 children() 与 onSubmit(values)，父组件 ref.set(data, cb).show()。 */
class UIFormModal extends React.Component {
    constructor(props) {
        super(props);
        this.state = { show: false, confirmLoading: false };
        this.bodyStyle = {};
        this.data = {};
        this.labelPosition = 'top';
        this.labelWidth = undefined;
        if (this.props.labelPosition) this.labelPosition = this.props.labelPosition;
        if (this.props.height) this.bodyStyle = { overflow: 'auto', height: this.props.height };
        if (this.props.labelWidth) this.labelWidth = this.props.labelWidth;
        this.form = React.createRef();
    }
    show = () => this.setState({ show: true }, this.onShow);
    onShow = () => { };
    hide = () => this.setState({ show: false }, () => { if (this.onHidden) this.onHidden(); });
    toLocaleString = (value) => {
        if (value instanceof Date) return value.toLocaleString();
        if (Array.isArray(value)) return value.map(v => this.toLocaleString(v));
        if (value && typeof value === 'object') {
            var r = {};
            for (var k in value) if (Object.prototype.hasOwnProperty.call(value, k)) r[k] = this.toLocaleString(value[k]);
            return r;
        }
        return value;
    };
    getFooter() {
        if (this.props.footer === 'hide') return <></>;
        if (this.props.footer === 'hideOk') return <Button onClick={() => this.hide()}>取消</Button>;
        if (this.props.footer) return this.props.footer;
        return <>
            <Button theme='solid' type='primary' loading={this.state.confirmLoading} onClick={() => this.onOk()}>确认</Button>
            <Button onClick={() => this.hide()}>取消</Button>
        </>;
    }
    onOk = () => {
        this.form.current.formApi.validate().then(values => {
            values = this.toLocaleString(values);
            if (this.onSubmit) {
                this.setState({ confirmLoading: true }, () => {
                    Promise.resolve(this.onSubmit(values)).then(() => this.setState({ confirmLoading: false }));
                });
            }
        }).catch(() => { });
    };
    render() {
        return <Modal footer={this.getFooter()} fullScreen={this.props.fullScreen} bodyStyle={this.bodyStyle}
            title={this.props.title ?? '编辑'} width={this.props.width ?? 360} confirmLoading={this.state.confirmLoading}
            centered visible={this.state.show} onCancel={this.hide}>
            <Form ref={this.form} initValues={this.data} labelPosition={this.labelPosition} labelWidth={this.labelWidth}>
                {this.children()}
            </Form>
        </Modal>;
    }
}

class DeleteConfirm extends React.Component {
    onConfirm = () => { if (this.props.onClick) this.props.onClick(); };
    render() {
        return <Popconfirm disabled={this.props.disabled} onConfirm={this.onConfirm} showArrow
            okButtonProps={{ type: 'danger' }} className='ConfirmDelete' content={this.props.content || "是否确认删除?"}>
            {this.props.children}
        </Popconfirm>;
    }
}

class OperateConfirm extends React.Component {
    onConfirm = () => { if (this.props.onClick) this.props.onClick(); };
    render() {
        return <Popconfirm onConfirm={this.onConfirm} showArrow okButtonProps={{ type: 'warning' }}
            className='ConfirmDelete' content={this.props.content || "是否确认操作?"}>
            {this.props.children}
        </Popconfirm>;
    }
}

class SpaceBetween extends React.Component {
    render() { return <div className='method-flex'>{this.props.children}</div>; }
}

/**
 * 只读弹窗的底部按钮：单个「关闭」。
 *
 * 只读弹窗（日志查看、工具详情、对话内容、召回结果）没有任何确认动作，
 * 给「确认 / 取消」会让用户以为有未提交的修改。统一成一个「关闭」，
 * 语义就是「看完了」。
 */
function ModalCloseButton({ onClose }) {
    return <Button onClick={onClose}>关闭</Button>;
}

const ToastUI = {
    info: (msg, duration = 3) => Toast.info({ content: msg, top: '75%', stack: true, showClose: false, duration }),
    error: (msg, duration = 3) => Toast.error({ content: msg, top: '75%', stack: true, showClose: false, duration }),
    warning: (msg, duration = 3) => Toast.warning({ content: msg, top: '75%', stack: true, showClose: false, duration }),
    success: (msg, duration = 3) => Toast.success({ content: msg, top: '75%', stack: true, showClose: false, duration }),
};

export { SearchBox, SimpleTablePage, SimpleDataTable, DataTable, ToastUI, ContentPage, TablePage, SpaceBetween, DropdownButton, UIModal, DeleteConfirm, UIFormModal, OperateConfirm, ModalCloseButton };
