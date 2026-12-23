import React from 'react';
import { Routes, Route } from 'react-router-dom';
import { Layout, Breadcrumb, Nav } from '@douyinfe/semi-ui';
import { useMenuHelp } from '../Common/Common';
import { MenuItems } from '../Common/MenuItems';

/**
 * 应用外壳：左侧 Nav + 右侧面包屑/内容区（同 NLAM 布局）。
 * 菜单/路由/面包屑全部由 MenuItems 单一数据源驱动（useMenuHelp）。
 * 本项目无鉴权、无用户体系，故不含 UserTag / 登录。
 */
function App() {
    var menu = useMenuHelp(MenuItems);
    return <div className='BodyPage'>
        <Layout.Sider>
            <Nav {...menu.navProps} header={{
                logo: <div className='vlam-brand'>
                    <strong>VLAM</strong>
                    <small>本地 Agent 上下文数据库</small>
                </div>,
                link: '/',
            }} />
        </Layout.Sider>
        <Layout.Content className="Content">
            <Layout.Header className='ContentHeader'>
                <Breadcrumb>
                    {menu.breadcrumbs.map((item, index) => <Breadcrumb.Item key={index}>{item}</Breadcrumb.Item>)}
                </Breadcrumb>
            </Layout.Header>
            <Layout.Content className='ContentBody'>
                <Routes>
                    {menu.routeConfigs.map(c => <Route key={c.key} path={c.path} element={c.element} />)}
                </Routes>
            </Layout.Content>
        </Layout.Content>
    </div>;
}

export default App;
