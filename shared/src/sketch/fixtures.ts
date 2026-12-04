// 引擎测试与样张用的示例源码
export const V4 = `sketch layout 960
text 画图怎么选（样张 v4） big
row gap=48
  grid cols=2 gap=40
    diamond q1 一句话说得清？
    box none 不画 dash
    diamond q2 不超过 4 个节点？
    box ascii 字符画
    box sk 手绘草图|布局 · 流程 bold
    _
  win 会话页
    row gap=12
      box side w=1 fill dash
        lines 6
      col w=3 gap=14
        lines 2
        box msg 消息列表 fill grow
          lines 5
        box att 附件栏（新增） fill bold h=40
        box c 输入框 fill h=52
q1 -> none 是
q1 -> q2 否
q2 -> ascii 是
q2 -> sk 否 bold`;

export const IDEAS: Record<string, string> = {
  compare: `sketch idea
compare
  side 现在
    person 用户
    screen s1 7 个按钮
  side 改后
    person 用户
    screen s2 1 个入口 bold
s1 -> s2 收起
note s2 其他功能进「更多」`,
  hub: `sketch idea
hub
  cloud core 草图引擎 ring
  doc 布局图
  bubble 创意图
  screen 网页画布
  phone 手机
  magnifier 自检`,
  journey: `sketch idea
journey
  person 用户提需求
  think 模型构思
  doc 写 DSL
  check 自检通过 bold
  screen 画布展示`,
  scene: `sketch idea
scene
  person 设计师
  bubble 这里挤了
  screen 草图画布 underline
  spark 拖一下就好`,
  zoom: `sketch idea
zoom
  screen 会话页
  box 附件栏 bold
  doc 已选文件`,
  stack: `sketch idea
stack
  db 数据层
  cloud 服务层
  screen 界面层 bold`,
};
