/**
 * 本地曲库（扫描 / 导入 / 歌曲表 / 歌单 / 空态）
 *
 * 本文件由**单一 owner** 独占编辑（另一语言版本在同名 en/ 目录下，同一人一起改），
 * 以免多人同时改同一个字典文件产生写冲突。
 *
 * 编写约定：
 * - 键名用英文小驼峰，按「页面/分组/词条」三层摆放，不要拍平成一层；
 * - 复数用键后缀：`xxx_one` / `xxx_other`（两种语言都要写，中文两份值相同）；
 * - 插值用 `{name}`，且**两种语言的占位符集合必须一致**（一致性测试会判红）；
 * - 这里只放**给人看的文案**。供匹配/比较用的领域数据（如 coverMatch 的
 *   繁简映射表、"未知艺术家" 这类参与匹配的占位值）不得进字典；
 * - 不要在这里写「{count} 首歌」以外的拼接式句子：需要拼接的用整句 + 占位符。
 *
 * 归属判据：**页面/组件名 + 名词**（歌单、文件夹选择器、重复曲目）放本命名空间；
 * 纯动作词（确定/取消/重试/播放/下一首）优先用 common.action.*，
 * 纯字段名（标题/艺术家/专辑/时长/本地/在线）优先用 common.label.*，
 * 纯计数单位（首歌/项/个文件）优先用 common.unit.*——不要在这里重复造。
 */
const library = {
  /** 曲目/歌单的通用动作（菜单项、页头按钮） */
  action: {
    importMusic: '导入音乐',
    goToLibrary: '去{label}',
    backToLibrary: '返回{label}',
    playAll: '播放全部',
    viewDetails: '查看歌曲详情',
    playNext: '下一首播放',
    addToQueue: '添加到队列',
    addToPlaylist: '添加到歌单',
    like: '收藏',
    unlike: '取消收藏',
    sortBy: '排序方式',
    moreActions: '更多操作',
    /**
     * 从曲库移除单曲。
     *
     * 措辞刻意是「从曲库移除」而不是「删除」：本操作**只删数据库记录与封面缓存**，
     * 磁盘上的音频文件原样保留。说成「删除」会让用户以为文件没了。
     */
    removeFromLibrary: '从曲库移除',
    removeFromLibraryHint: '只从曲库移除记录，不会删除磁盘上的音频文件',
    /**
     * 删除歌曲：与「从曲库移除」并列的另一个动作，**会动磁盘文件**。
     * 措辞必须与上面那条形成对比，用户才不会把两者当成同一个操作。
     * 回收站/隔离目录这一层差异按平台渲染（桌面进系统回收站，移动端进应用隔离目录），
     * 文案只承诺「可找回」这个对两端都成立的事实。
     */
    deleteTrack: '删除歌曲',
    deleteTrackHint: '把音频文件移入回收站并从曲库移除，误删可从回收站找回',
    deleteTrackFailed: '删除失败，文件仍保留在原位置',
    /** 在文件管理器中定位（桌面端 shell.showItemInFolder；移动端无此能力，入口隐藏） */
    revealInFolder: '在文件夹中显示',
    /** 歌单内拖动排序的提示（无拖动手柄时用按钮触发） */
    moveUp: '上移',
    moveDown: '下移',
  },
  /** 曲库浏览标签：歌曲 / 专辑 / 艺术家（后两个复用 common.label.*） */
  tab: {
    songs: '歌曲',
  },
  /** 排序项（标题/艺术家/专辑/时长复用 common.label.*） */
  sort: {
    default: '默认排序',
    addedAt: '添加时间',
    asc: '升序',
    desc: '降序',
  },
  /** 重新扫描入口（扫描中的状态文案复用 common.state.scanning） */
  rescan: {
    tooltip: '重新扫描，同步已删除的歌曲',
  },
  /** 曲目来源的展示名（网络存储复用 nav.source.webdav） */
  source: {
    localFile: '本机文件',
    quoted: '「{name}」',
    fromNetworkStorage: '来自网络存储「{name}」',
  },
  empty: {
    title: '还没有音乐',
    hint: '导入你的音乐文件夹，开始构建你的专属曲库',
  },
  /** 专辑/艺术家分组卡片的副标题：`歌手 · N 首歌` */
  group: {
    albumSubtitle: '{subtitle} · {count} 首歌',
  },
  recent: {
    title: '最近播放',
    empty: {
      title: '还没有播放记录',
      hint: '导入音乐后，你播放的歌曲会出现在这里',
    },
  },
  liked: {
    title: '我喜欢的音乐',
    empty: {
      title: '还没有收藏的歌曲',
      hint: '在歌曲上点击爱心，它们会出现在这里',
    },
  },
  /**
   * 用户歌单。**中文一律叫「歌单」，不叫「播放列表」**——后者在中文里会被读成
   * 「播放队列」（当前正在播的那串歌，`nav.item.queue`），两者是不同对象。
   * 英文侧仍是 Playlist，故本组键名保留 playlist，只改译文。
   */
  playlist: {
    /** 歌单页眉标（页头大标题是歌单名，眉标说明「这是什么」） */
    title: '歌单',
    new: '新建歌单',
    /** 菜单项：省略号表示「会打开对话框」 */
    newMenu: '新建歌单…',
    namePlaceholder: '歌单名称',
    createAndAdd: '创建并添加',
    /** 导入歌单时的默认名（同时用于输入框占位与创建时的兜底名） */
    defaultImportName: '导入的歌单',
    notFound: '歌单不存在',
    empty: '暂无歌单',
    exportM3u: '导出为 M3U',
    importM3u: '导入 M3U 文件',
    importLink: '导入歌单（链接/文本）',
    delete: '删除歌单',
    removeTrack: '从歌单移除',
    importInvalidFile: '文件中没有找到有效的音乐路径',
    importNoMatch: '没有匹配到{label}中的歌曲，请先扫描包含这些歌曲的目录',
    emptyTitle: '歌单为空',
    emptyHint: '从{label}中添加歌曲',
  },
  /** 歌单导入对话框（链接/纯文本 → 本地匹配 → 在线补齐） */
  import: {
    title: '导入歌单',
    description:
      '粘贴歌单分享链接或纯文本（每行一首：歌名 - 歌手）。应用不内置任何平台的抓取器：链接解析由你配置的音源提供（设置里填好音源的服务地址与密钥即可），纯文本导入无需任何配置。',
    textPlaceholder: '粘贴歌单分享链接，或按行粘贴歌曲列表：\n七里香 - 周杰伦\n晴天 - 周杰伦',
    namePlaceholder: '歌单名称（可选，默认「{name}」）',
    notice: '仅导入歌名/歌手等元数据；在线歌曲只展示与在线播放，不会下载',
    parsing: '解析中…',
    parse: '解析并预览',
    summary: '共 {total} 首 · 本地 {local} 首',
    summaryPending: '共 {total} 首 · 本地 {local} 首 · 待在线匹配 {pending} 首',
    matching: '匹配中',
    progress: '在线匹配中 {done}/{total}…',
    repaste: '重新粘贴',
    create: '创建歌单',
    emptyResult: '没有解析出任何歌曲，请检查粘贴内容（每行一首：歌名 - 歌手）',
    nothingMatched: '没有可导入的歌曲：本地曲库未匹配，在线匹配也无结果',
    /** 导入结果提示：有无在线曲目 × 有无未找到曲目，四种组合各一条整句 */
    toast: {
      resultLocal: '成功导入 {count} 首（本地 {local} 首）',
      resultMixed: '成功导入 {count} 首（本地 {local} 首，在线 {online} 首）',
      resultLocalSkipped: '成功导入 {count} 首（本地 {local} 首）\n{skipped} 首未找到，已跳过',
      resultMixedSkipped: '成功导入 {count} 首（本地 {local} 首，在线 {online} 首）\n{skipped} 首未找到，已跳过',
    },
  },
  /** 移动端文件夹选择器 */
  folderPicker: {
    title: '选择扫描目录',
    description: '浏览并选择包含音乐文件的文件夹',
    confirm: '选择此目录',
    storage: '存储',
    noSubfolders: '此目录下没有子文件夹',
    emptyHint: '可点击下方「{label}」直接使用当前位置',
    up: '返回上级',
    current: '当前：{path}',
  },
  /** 重复曲目明示（去重只影响展示，明细必须可查） */
  duplicate: {
    badge: '重复',
    summary: '· 已隐藏 {count} 首重复曲目',
    keptHidden: '保留 {kept} · 隐藏 {hidden}',
    introSummary:
      '以下歌曲在多个来源中存在副本，列表只展示一份（本机文件优先）。记录没有删除，歌单/收藏引用仍有效：',
    introBadge: '这首歌曲存在多个副本，列表只展示一份。记录没有删除：',
  },
  /**
   * 加密音频（QQ 音乐等平台下载落盘的密文）：识别 + 「用音源重下一份」。
   *
   * 措辞刻意不出现「解密」：应用不做解锁（那既踩版权红线，对新方案也未必可行），
   * 走的是用户自己音源的重下链路。用户看到的原因是「文件是平台加密的、播不了」，
   * 看到的出路是「换一份能播的」。
   */
  encrypted: {
    bannerTitle: '发现 {count} 个加密音频文件',
    bannerHint: '这些是音乐平台（如 QQ 音乐）下载的加密文件，内容不是标准音频，无法播放。可以用你自己的音源按歌名重新下载一份可播放的副本。',
    bannerAction: '处理',
    bannerDismiss: '忽略',
    dialogTitle: '扫描到 {count} 首加密歌曲',
    dialogDesc: '这些文件来自音乐平台的加密下载，应用无法直接播放。需要用你自己的音源按歌名重新下载一份可播放的副本吗？（不涉及解密，走的是普通的搜索下载）',
    dialogEmpty: '没有待处理的加密文件',
    start: '全部重新下载',
    starting: '正在处理…',
    cancel: '取消',
    later: '稍后',
    progress: '已处理 {done}/{total}',
    noSource: '还没有可用的音源：请先在「设置 → 音源」里配置一个，再回来重下',
    unsupported: '当前平台不支持内置下载',
    matched: '命中：{artist} - {title}',
    importedFailed: '已下载，但没进曲库（文件在下载目录，重扫该目录即可）',
    statusPending: '待处理',
    statusRunning: '正在下载…',
    statusDone: '已重下',
    statusNoMatch: '未匹配到',
    statusNoAddress: '取不到下载地址',
    statusFailed: '失败',
    summary: '完成 {done} 首，未匹配 {missed} 首，失败 {failed} 首',
    // 批量替换（多选 + 有界并发 + 可选清理原件）
    selectAll: '全选',
    selectNone: '取消全选',
    selectedCount: '已选 {count} 首',
    replaceSelected: '替换所选',
    replaceAll: '全部替换',
    replaceToggle: '替换原加密文件',
    replaceToggleHint: '下载并入库成功后，把原加密文件移入回收站（可撤销）。未入库的不动，避免两头空。',
    replaceUnsupported: '当前平台没有「移入回收站」能力，这里只下载、不清理原件',
    concurrency: '同时下载',
    concurrencyUnit: '{n} 首',
    canceledCount: '已取消 {count} 首',
    statusCanceled: '已取消',
    sourceRemoved: '原件已清理',
    sourceKept: '原件已保留',
    cleanupFailed: '原件清理失败：{reason}',
    nothingSelected: '还没选任何一首',
    summaryWithCleanup: '完成 {done} 首（清理原件 {removed} 首），未匹配 {missed} 首，失败 {failed} 首',
    summaryCanceled: '已取消剩余 {count} 首',
    family: {
      qqmusic: 'QQ 音乐',
      netease: '网易云音乐',
      kugou: '酷狗音乐',
      kuwo: '酷我音乐',
      xiami: '虾米音乐',
    },
  },
  /** 域内错误兜底文案：抛出侧给键、显示侧按当前语言渲染 */
  error: {
    /** `{reason}` 是音源侧的原始原因（未配置接口/超时/HTTP 状态），原样透出不吞信息 */
    parseFailed: '歌单解析失败：{reason}',
    readDirFailed: '无法读取该目录，请检查存储权限',
    scanPartialFailed: '部分目录扫描失败，请检查目录是否存在且可访问',
    scanUnsupported: '当前浏览器不支持访问本地文件，请使用 Chrome/Edge 或桌面版、安卓版',
  },
}

export default library
