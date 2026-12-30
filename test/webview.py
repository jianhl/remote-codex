"""在 Chromium 中加载实际打包后的 Webview 资源。消息与用量均为本地示例，测试不读取用户账号。"""
from pathlib import Path
import os
import time
import base64
from playwright.sync_api import sync_playwright, expect

MEDIA = Path(__file__).resolve().parent.parent / "media"
THEME = """
:root {
  --vscode-foreground:#d3d3d3; --vscode-descriptionForeground:#ababab;
  --vscode-sideBar-background:#191a1b; --vscode-editor-background:#1f1f1f;
  --vscode-editorWidget-background:#202123; --vscode-menu-background:#252628;
  --vscode-button-background:#0078d4; --vscode-button-foreground:white;
  --vscode-toolbar-hoverBackground:#ffffff17; --vscode-font-family:Arial,'Noto Sans CJK SC',sans-serif;
  --vscode-textLink-foreground:#70b7ff; --vscode-editorWarning-foreground:#e9ac61;
  --vscode-focusBorder:#0078d4; --vscode-widget-shadow:#0006;
}
"""
USAGE = {
    "type": "usage", "status": "ok", "plan": "plus", "lifetimeTokens": 1234567, "peakDailyTokens": 65432,
    "groups": [{"name": "Codex", "balance": "23.50", "windows": [
        {"kind": "primary", "minutes": 300, "usedPercent": 24, "resetsAt": 1800000000},
        {"kind": "secondary", "minutes": 10080, "usedPercent": 61, "resetsAt": 1800259200},
    ]}]
}
FOLDER = "/demo/remote-codex"
SNAPSHOT = {"type": "snapshot", "remote": "ssh-remote", "folder": FOLDER,
            "state": {"cwd": FOLDER, "ready": True, "tasks": [], "approvals": [], "model": "GPT-6.2-Sol"}}


def assets(route):
    # 保留与 VS Code 相同的 CSP 约束。禁止访问任何真实网络。
    name = route.request.url.split("/")[-1]
    if name == "index.html":
        html = (MEDIA / name).read_text().replace("{{source}}", "'self'").replace("{{nonce}}", "test")
        route.fulfill(content_type="text/html", body=html.replace("{{css}}", "workbench.css").replace("{{js}}", "chat.js"))
    elif name == "workbench.css":
        route.fulfill(content_type="text/css", body=THEME + (MEDIA / name).read_text())
    elif name == "chat.js":
        route.fulfill(content_type="application/javascript", body=(MEDIA / name).read_text())
    else:
        route.abort()


def run(page):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(2500)
    page.route("**/*", assets)
    page.add_init_script("window.packets=[];window.acquireVsCodeApi=()=>({postMessage:m=>window.packets.push(m)})")
    page.goto("http://local.test/index.html")
    send = lambda obj: page.evaluate("data=>dispatchEvent(new MessageEvent('message',{data}))", obj)
    latest = lambda: page.evaluate("packets.filter(p=>p.type==='usage').at(-1)?.requestId")
    menu = page.locator("#usageMenu")
    trigger = page.locator("#connectionMenu")
    send({**SNAPSHOT, "remote": "macos"})
    expect(page.locator("#connection")).to_have_text("macOS · 常驻")
    send(SNAPSHOT)
    send({"type": "page", "recent": True, "cwd": FOLDER, "rows": [
        {"title": name, "id": str(n), "updated": int(time.time() * 1000) - (n+1) * 3600000} for n, name in enumerate(
        ["验证关闭编辑器后的任务恢复", "检查工程中的历史会话", "SSH 和 WSL 连接测试"])]})
    expect(trigger).to_contain_text("SSH")
    assert latest() is None
    page.locator("#computer svg").click()
    expect(menu).to_be_visible()
    expect(menu).to_contain_text("正在读取")
    first = latest()
    send({**USAGE, "requestId": first})
    expect(menu).to_contain_text("剩余 76%")
    expect(menu).to_contain_text("剩余 39%")
    expect(menu).to_contain_text("1,234,567")
    expect(menu).to_contain_text("重置")
    expect(menu.locator("progress")).to_have_count(2)

    def measure(width, height, extra=""):
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
        # 水平滚动仅可发生在代码块或表格本身，整个页面和所有可见栏位不得被撑宽。
        failures = page.evaluate("""extra=>{
          const errors=[];
          const check=(condition, ...msg)=>{if(!condition) errors.push(msg)};
          const $=s=>document.querySelector(s);
          const rect=s=>$(s).getBoundingClientRect();
          const frame=rect('#composer');
          check(frame.left>=7 && frame.left<=17 && Math.abs(innerWidth-frame.right-frame.left)<1,'输入框',frame.left,frame.right);
          if(!$('#timeline').hidden && $('#timeline').children.length)
            check(Math.abs(rect('#timeline').left-frame.left)<1 && Math.abs(rect('#timeline').width-frame.width)<=17,'消息宽度');
          const boxes='html,body,#top,#scroll,#composer,#environment,.controls,#usageMenu,#connectionMenu,#project,#send'+extra;
          for(const el of document.querySelectorAll(boxes)){
            if(!el.getClientRects().length)continue;
            const b=el.getBoundingClientRect();
            check(b.left>=-0.5 && b.right<=innerWidth+0.5,el.id||el.tagName,b.left,b.right);
            if(el.id!=='project')check(el.scrollWidth<=el.clientWidth+1,el.id||el.tagName,el.scrollWidth,el.clientWidth);
          }
          if($('#usageMenu').matches(':popover-open')){
             const box=rect('#usageMenu');
             check(box.top>=0 && box.bottom<=innerHeight,'菜单高度',box.top,box.bottom);
          }
          return errors;
        }""", extra)
        assert not failures, (width, height, failures)

    widths = [240, 289, 320, 350, 375, 460, 461, 600, 840, 960, 1440]
    for w in widths:
        measure(w, 760)
    measure(289, 260)
    measure(960, 720)
    if os.getenv("RC_UI_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["RC_UI_SHOTS"], "usage-demo.png"))
    page.locator("#usageRefresh").click()
    expect(menu).to_contain_text("正在读取")
    second = latest()
    assert first != second
    send({**USAGE, "requestId": first})
    expect(menu).to_contain_text("正在读取")
    send({"type": "usage", "requestId": second, "status": "apiKey"})
    expect(menu).to_contain_text("API Key")
    page.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    trigger.focus()
    page.keyboard.press("Enter")
    expect(menu).to_contain_text("正在读取")
    send({"type": "usage", "requestId": latest(), "status": "error"})
    expect(menu).to_contain_text("读取用量失败")
    page.locator("#usageRefresh").click()
    send({"type": "usage", "requestId": latest(), "status": "signedOut"})
    expect(menu).to_contain_text("codex login")
    expect(menu).not_to_contain_text("独立目录")
    page.locator("#usageRefresh").click()
    send({"type": "usage", "requestId": latest(), "status": "cliMissing"})
    expect(menu).to_contain_text("remoteCodex.executable")
    page.locator("#prompt").click()
    expect(menu).to_be_hidden()
    page.locator("#connection").click()
    expect(menu).to_contain_text("正在读取")
    send({**SNAPSHOT, "state": None, "error": "已断开"})
    expect(menu).to_contain_text("请先连接")
    send({**USAGE, "requestId": latest()})
    expect(menu).not_to_contain_text("76%")
    send({**SNAPSHOT, "remote": "wsl"})
    expect(menu).to_contain_text("WSL")
    page.locator("#usageDetails").click()
    expect(page.locator("aside")).to_be_visible()
    expect(menu).to_be_hidden()
    page.keyboard.press("Escape")

    # 终端自动启动时只显示进度。失败后允许手动重试，网页不提供主机名、路径或草稿。
    terminal = page.locator('#startInTerminal')
    expect(terminal).to_be_hidden()
    expect(page.locator('#enableOfficial,#shareThread,#syncOfficial')).to_have_count(0)
    failure = {**SNAPSHOT, 'state': None, 'canStartInTerminal': True, 'error': 'SSH 启动失败。' + 'x' * 600}
    send(failure)
    expect(terminal).to_be_visible()
    for w in [240, 288, 480]:
        measure(w, 480, ',#alert,#startInTerminal,#reconnect')
    terminal.click()
    assert page.evaluate('packets.at(-1)') == 'startInTerminal'
    send({**failure, 'terminalStarting': True})
    expect(terminal).to_be_hidden()
    expect(page.locator('#reconnect')).to_be_hidden()
    expect(page.locator('#alert')).to_contain_text('正在通过 VS Code 终端启动')
    expect(page.locator('#connection')).to_have_text('SSH · 终端启动中')
    send({**failure, 'error': '终端连接超时'})
    expect(terminal).to_be_visible()
    expect(page.locator('#reconnect')).to_be_visible()
    expect(terminal).to_be_enabled()
    send(SNAPSHOT)
    expect(terminal).to_be_hidden()
    expect(page.locator('#alert')).to_be_hidden()
    measure(960, 720)
    print('自动终端启动进度、失败重试和连接成功恢复通过。')

    # 历史记录和只读工程浏览器独立。切换标签时即使上一页迟到也不能混入别的工作区。
    history = page.get_by_role("button", name="查看历史记录", exact=True)
    current = page.get_by_role("tab", name="当前工作区")
    all_chats = page.get_by_role("tab", name="全部工作区")
    search = page.locator("#quickSearch")
    latest_history = lambda: page.evaluate("packets.filter(p=>p.type==='browse' && p.requestId).at(-1)")
    def answer_history(request, rows, cursor=None):
        send({"type": "chatHistory", "requestId": request["requestId"], "all": request["all"],
              "rows": rows, "next": cursor})
    now = int(time.time() * 1000)
    items = [{"id": "row-" + str(n), "title": name, "updated": now - (n + 1) * 3600000}
             for n, name in enumerate(["检查会话在 SSH 断开后的恢复状态", "在工作台显示历史聊天",
                                        "整理本周的工作记录", "改进图表导出", "调整安装流程",
                                        "修复文件预览窗口", "验证 Windows 与 WSL 的文件映射"]
                                       + ["历史会话 " + str(i) + " 小结" * 25 for i in range(20)])]
    foreign_row = {"id": "outside", "title": "整理另一工程的需求", "projectName": "其他工作区",
                   "project": "/another", "updated": now - 300000, "status": "notLoaded", "activity": {}}
    history.click()
    expect(current).to_have_attribute("aria-selected", "true")
    expect(search).to_be_focused()
    original = latest_history()
    assert not original["all"] and original["cursor"] is None
    all_chats.click()
    expect(all_chats).to_have_attribute("aria-selected", "true")
    assert latest_history()["all"]
    answer_history(latest_history(), [*reversed(items), foreign_row, items[1]], "second")
    answer_history(original, [{"id": "late", "title": "已失效的响应", "updated": now}])
    choices = page.locator("#quickList .recent")
    expect(choices).to_have_count(len(items) + 1)
    expect(choices.first).to_contain_text(foreign_row["title"])
    expect(choices.first.locator("small.inProgress")).to_have_text("执行中")
    expect(choices.nth(1)).to_contain_text(items[0]["title"])
    expect(page.locator("#quickList")).not_to_contain_text("已失效")
    for w in widths:
        measure(w, 640, ",#quick,#quickTabs,#quickFilter,#quickList,#quickScroll,.recent")
        box = page.locator("#quick").bounding_box()
        assert w - 34 <= box["width"] <= w - 12 and box["height"] <= 341, box
    measure(240, 185, ",#quick,#quickTabs,#quickFilter,#quickScroll")
    assert page.locator("#quick").evaluate("e=>e.getBoundingClientRect().bottom<=innerHeight")
    measure(375, 740)
    if os.getenv("RC_UI_SHOTS"):
        page.locator("#quick").screenshot(path=os.path.join(os.environ["RC_UI_SHOTS"], "history.png"))
    y = search.bounding_box()["y"]
    page.locator("#quickScroll").evaluate("el=>el.scrollTop=el.scrollHeight")
    expect(page.locator("#quickList")).to_have_attribute("aria-busy", "true")
    assert latest_history()["cursor"] == "second"
    assert search.bounding_box()["y"] == y
    answer_history(latest_history(), [items[-1], {"id": "old", "title": "找到更早的聊天", "updated": 1}])
    expect(choices).to_have_count(len(items) + 2)
    search.fill("更早")
    expect(choices).to_have_count(1)
    page.locator("#clearQuick").click()
    search.fill("其他工作区")
    expect(choices).to_have_count(1)
    search.press("Enter")
    assert page.evaluate("packets.at(-1)") == {"type": "openHistory", "threadId": "outside"}
    expect(page.locator("#quick")).to_be_hidden()
    expect(page.locator("#library")).to_be_hidden()
    send({"type": "switched"})
    history.click()
    expect(current).to_have_attribute("aria-selected", "true")
    expect(search).to_have_value("")
    answer_history(latest_history(), items[:3])
    search.press("ArrowDown")
    expect(choices.first).to_be_focused()
    page.keyboard.press("Enter")
    assert page.evaluate("packets.at(-1)") == {"type": "switch", "threadId": "row-0"}
    send({"type": "switched"})
    history.click()
    current.press("ArrowRight")
    expect(all_chats).to_have_attribute("aria-selected", "true")
    answer_history(latest_history(), [])
    expect(page.locator("#quickStatus")).to_contain_text("暂无")
    page.keyboard.press("Escape")
    expect(history).to_be_focused()
    print("历史菜单双标签、按时间排序、窄屏宽屏、固定搜索、滚动分页、去重、键盘和直接打开通过。")
    rename_chats(page, send, measure)

    # 模拟窄屏、多根工作区、长工程名及包含不可折行代码的真实 Markdown 消息。
    folder = FOLDER + "-" + "x" * 180
    code = "~" * 3 + "ts\n" + "abcd" * 180 + "\n" + "~" * 3
    task = {"id": "task", "status": "completed", "entries": [
        {"kind": "user", "text": "问题" + "a" * 120},
        {"kind": "assistant", "text": code + "\n\n|Title|Title|\n|---|---|\n|" + "b"*300 + "|123|"}]}
    workspace = {"id": "workspace:test", "name": "工作区" + "a"*120, "roots": [folder, "/demo/second"]}
    send({**SNAPSHOT, "remote": "wsl", "folder": folder, "projectName": workspace["name"],
          "state": {**SNAPSHOT["state"], "cwd": folder, "workspace": workspace,
                    "threadId": "t", "tasks": [task], "model": "m"*100}})
    expect(page.locator("#project")).to_have_text(workspace["name"])
    page.locator("#connection").click()
    expect(menu).to_contain_text("正在读取")
    send({**USAGE, "requestId": latest()})
    for w in widths:
        measure(w, 800)
    expect(page.locator(".markdown table")).to_be_visible()
    page.locator("#usageProjects").click()
    expect(page.locator("#library")).to_be_visible()
    send({"type": "projects", "projects": [
        {"cwd": folder, "name": "a"*120, "count": 2, "updated": 0},
        {"cwd": folder, "id": workspace["id"], "name": workspace["name"], "count": 1, "updated": 0},
    ]})
    expect(page.locator(".directory")).to_have_count(2)
    for w in [240, 289, 375, 600, 700, 1440]:
        measure(w, 660, ",#library,#library header,#catalog,#projects,.directory")
    page.locator("#local").click()
    assert page.evaluate("packets.at(-1).project") == workspace["id"]
    page.keyboard.press("Escape")
    trigger.click()
    expect(menu).to_be_visible()
    send(SNAPSHOT)
    expect(menu).to_be_hidden()
    # 同一轮、同一文件多次编辑，另有一次新增操作。模拟打包后的视图与宿主交互。
    path = FOLDER + '/' + 'long_name_' * 14 + 'example.py'
    op = {"kind": "files", "status": "completed", "text": path,
          "changes": [{"path": path, "kind": {"type": "update"}, "diff": "@@ -1 +1 @@\n-old\n+new\n"}]}
    task = {"id": "round", "status": "completed", "entries": [
        {"kind": "user", "text": "请修改示例文件", "id": "msg"},
        {**op, "id": "one"}, {**op, "id": "two", "changes": [
            *op["changes"], {"path": FOLDER + "/new.ts", "kind": {"type": "add"}, "diff": "export {};\n"}]},
        {"kind": "assistant", "text": "已完成修改。", "id": "reply"}]}
    sample = {**SNAPSHOT, "state": {**SNAPSHOT["state"], "threadId": "thread", "tasks": [task]}}
    send(sample)
    group = page.locator("#timeline .changes")
    header = group.locator(":scope > summary")
    row = group.locator(".change").first
    expect(group).to_have_count(1)
    expect(header).to_contain_text("2 个文件 · 3 次编辑")
    expect(header).to_contain_text("+3")
    expect(header).to_contain_text("−2")
    summary = page.locator("#changeSummary")
    expect(summary).to_contain_text("此智能体修改了 2 个文件")
    expect(page.locator("#changeLines")).to_have_text("+3 -2")
    expect(page.locator("#changeList")).to_be_hidden()
    expect(row).to_be_hidden()
    header.click()
    expect(row).to_be_visible()
    row.locator("summary").click()
    expect(row.locator("pre")).to_be_visible()
    send(sample)
    expect(row.locator("pre")).to_be_visible()
    for width in widths:
        measure(width, 760, ",.changes,.changes summary,.change,.change pre,.file-actions")
        for buttons in group.locator(".file-actions").all():
            first = buttons.locator(".open-file").bounding_box()
            second = buttons.locator(".review-file").bounding_box()
            assert first["x"] + first["width"] <= second["x"] and first["y"] == second["y"], width
    measure(390, 760)
    if os.getenv("RC_UI_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["RC_UI_SHOTS"], "changes.png"))
    calls = lambda: page.evaluate("packets.filter(p=>p.type==='openDiff')")
    expected = {"type": "openDiff", "threadId": "thread", "turnId": "round",
                "entryId": "one", "index": 0, "preview": False}
    opens = lambda: page.evaluate("packets.filter(p=>p.type==='openFile')")
    open_file = {**expected, "type": "openFile"}
    expect(group.locator("button.open-file")).to_have_count(3)
    expect(group.locator("button.open-file + button.review-file svg")).to_have_count(3)
    opener = row.get_by_role("button", name="在 VS Code 中打开文件 " + path.split("/")[-1])
    review = row.get_by_role("button", name="阅览修改前后对比 " + path.split("/")[-1])
    opener.click()
    opener.dblclick()
    opener.press("Enter")
    opener.press("Space")
    assert opens() == [open_file] * 4, opens()
    opener.press("Control+Enter")
    expect(row.locator("pre")).to_be_visible()
    last = group.locator(".change").last
    last.locator(".open-file").click()
    expect(last.locator("pre")).to_have_count(0)
    assert opens()[-1] == {**open_file, "entryId": "two", "index": 1}
    assert calls() == []
    for selector in [".addition", ".deletion", "summary code", ".diff-counts"]:
        row.locator(selector).dblclick()
    row.locator("pre").dblclick(position={"x": 2, "y": 2})
    last.locator("summary").dblclick()
    header.dblclick()
    assert calls() == [], calls()
    previous = opens()
    opener.focus()
    page.keyboard.press("Tab")
    expect(review).to_be_focused()
    review.press("Enter")
    review.press("Space")
    review.click()
    review.dblclick()
    assert calls() == [expected] * 4, calls()
    assert opens() == previous
    expect(row.locator("pre")).to_be_visible()
    row.locator("summary").press("Control+Enter")
    assert calls() == [expected] * 5, calls()
    last.locator(".review-file").click()
    expect(last.locator("pre")).to_be_hidden()
    assert calls()[-1] == {**expected, "entryId": "two", "index": 1}
    header.press("Control+Enter")
    assert calls()[-1] == {k: v for k, v in expected.items() if k not in ["entryId", "index"]}
    send({**sample, "state": {**sample["state"], "threadId": "another", "supportsHistoryPages": True}})
    expect(row).to_be_hidden()
    page.locator("#project").click()
    send({"type": "page", "cwd": FOLDER, "next": None, "rows": [
        {"title": "历史示例", "updated": 1700000000000, "id": "thread"}]})
    # 快速列表结果延迟到达时，不能覆盖正在预览的目录或混进历史分页。
    send({"type": "page", "cwd": FOLDER, "recent": True, "rows": [
        {"title": "快速列表", "updated": 1700000000000, "id": "quick"}]})
    expect(page.locator("#sessions")).to_contain_text("最后提交于")
    expect(page.locator("#sessions button")).to_have_count(1)
    expect(page.locator("#sessions")).not_to_contain_text("快速列表")
    page.locator("#sessions button").click()
    send({"type": "preview", "cwd": FOLDER, "threadId": "thread", "tasks": [{**task, "earlierEntries": True}], "next": None})
    req = page.evaluate("packets.at(-1)")
    assert req['type'] == 'entryHistory' and req['preview'] and req['threadId'] == 'thread'
    send({**req, 'error': '读取超时'})
    page.locator('#preview .history-page button').click()
    retry = page.evaluate("packets.at(-1)")
    assert retry['requestId'] != req['requestId']
    send({**retry, 'entries': [{'id': 'first', 'kind': 'user', 'text': '预览开头'}], 'next': None})
    expect(page.locator('#preview')).to_contain_text('预览开头')
    expect(page.locator('#timeline')).not_to_contain_text('预览开头')
    expect(page.locator("#preview .change").first).to_be_hidden()
    page.locator("#preview .changes > summary").click()
    page.locator("#preview .change > summary").first.dblclick()
    assert len(calls()) == 7
    page.locator("#preview .review-file").first.click()
    assert calls()[-1] == {**expected, "preview": True}
    page.locator("#preview .open-file").first.click()
    assert opens()[-1] == {**open_file, "preview": True}
    assert len(calls()) == 8
    # 跨工程只读预览可查看保留的补丁，不能访问另一个工程的原文件。
    page.locator("#global").click()
    other = FOLDER + "-other"
    send({"type": "projects", "projects": [{"cwd": other, "name": "另一个工程", "count": 1, "updated": 0}]})
    page.locator("#projects .directory").click()
    send({"type": "page", "cwd": other, "next": None, "rows": [
        {"title": "其他会话", "updated": 1700000000000, "id": "foreign"}]})
    page.locator("#sessions button").click()
    send({"type": "preview", "cwd": other, "threadId": "foreign", "tasks": [task], "next": None})
    page.locator("#preview .changes > summary").click()
    expect(page.locator("#preview .open-file").first).to_be_disabled()
    page.locator("#preview .review-file").first.click()
    assert calls()[-1] == {**expected, "threadId": "foreign", "preview": True}
    page.keyboard.press("Escape")
    deleted = {**op, "id": "removed", "changes": [{"path": "gone.ts", "kind": {"type": "delete"}, "diff": "a\n"}]}
    send({**sample, "state": {**sample["state"], "threadId": "another", "tasks": [{**task, "entries": [deleted]}]}})
    header.click()
    expect(row.locator(".open-file")).to_be_disabled()
    expect(row.locator(".review-file")).to_be_enabled()
    row.locator(".review-file").click()
    assert calls()[-1] == {**expected, "threadId": "another", "entryId": "removed"}
    page.locator('#viewChanges').click()
    expect(page.locator('#changeList .change')).to_have_count(1)
    page.locator('#changeList .review-file').click()
    assert calls()[-1] == {**expected, "threadId": "another", "entryId": "removed"}
    send(sample)
    expect(page.locator('#changeList')).to_be_hidden()
    page.locator('#viewChanges').click()
    expect(page.locator('#changeList .change')).to_have_count(3)
    page.locator('#changeList .change').first.locator('.review-file').click()
    assert calls()[-1] == {**expected, 'entryId': 'two', 'index': 1}
    page.locator('#changeList .change').last.locator('.open-file').click()
    assert opens()[-1] == open_file
    for width in widths:
        measure(width, 740, ",#changeSummary,.summary-line,#changeList,#viewChanges,#changeList summary")
    page.locator('#viewChanges').press("Escape")
    expect(page.locator('#changeList')).to_be_hidden()
    send({**sample, "state": {**sample["state"], "threadId": "another"}})
    print("变更分组、刷新保留、切换收起、双击不触发对比、打开和阅览按钮、历史预览通过。")
    # 四个窗口收到同一轮次，界面既能追加消息也能中断，问题在其他电脑回答后自动消失。
    prompt = page.locator("#prompt")
    prompt.fill("不会发往别的会话的草稿")
    streamed = {**sample, "remote": "local-ssh", "targetHost": "test-host", "state": {
        **sample["state"], "supportsSteer": True, "connections": 4, "turnId": "round",
        "idleSeconds": 300, "cachedThreads": 2,
        "tasks": [{**task, "status": "inProgress"}]}}
    send(streamed)
    expect(prompt).to_have_value("")
    expect(page.locator("#connection")).to_contain_text("本地 → SSH")
    expect(page.locator("#interrupt")).to_be_visible()
    expect(page.locator("#send")).to_be_hidden()
    prompt.fill("   ")
    expect(page.locator("#interrupt")).to_be_visible()
    prompt.fill("补充")
    expect(page.locator("#interrupt")).to_be_hidden()
    expect(page.locator("#send")).to_be_enabled()
    expect(page.locator("#send")).to_be_visible()
    prompt.fill("")
    expect(page.locator("#interrupt")).to_be_visible()
    expect(page.locator("dl")).to_contain_text("已连接窗口4")
    expect(page.locator("dl")).to_contain_text("缓存会话2")
    expect(page.locator("dl")).to_contain_text("全部断开且空闲 5 分钟后停止工程服务")
    prompt.fill("追问当前任务")
    prompt.press("Enter")
    assert page.evaluate("packets.at(-1)") == {"type": "steer", "text": "追问当前任务",
                                               "turnId": "round", "threadId": "thread", "afterEntryId": "reply"}
    send({"type": "sent"})
    expect(page.locator("#interrupt")).to_be_visible()
    expect(page.locator("#send")).to_be_hidden()
    waiting = {**streamed, "state": {**streamed["state"], "approvals": [
        {"token": "test", "turnId": "round", "questions": [
            {"question": "选择格式", "options": [{"label": "简短", "description": "结论"}], "isOther": True},
            {"question": "补充内容", "isSecret": True}]}]}}
    page.set_viewport_size({"width": 290, "height": 680})
    many = [{**task, "id": "prior-" + str(n)} for n in range(8)]
    long_chat = {**streamed, "state": {**streamed["state"], "tasks": many + [task]}}
    long_question = {**waiting, "state": {**waiting["state"], "tasks": many + [task]}}
    send(long_chat)
    page.locator("#scroll").evaluate("e=>e.scrollTop=e.scrollHeight")
    send(long_question)
    assert page.locator("#scroll").evaluate("e=>e.scrollHeight-e.clientHeight-e.scrollTop") < 2
    page.locator("#scroll").evaluate("e=>e.scrollTop=90")
    send(long_chat)
    assert page.locator("#scroll").evaluate("e=>e.scrollTop") == 90
    send(waiting)
    expect(page.locator(".question select")).to_have_count(0)
    page.locator(".question .choice").click()
    page.locator(".question .primary").click()
    page.locator(".question input[type=password]").fill("测试回答")
    send(waiting)
    expect(page.locator(".question input[type=password]")).to_have_value("测试回答")
    for width in widths:
        measure(width, 760, ",.question,.question input")
    page.get_by_role("button", name="上一题").click()
    expect(page.locator(".question .choice")).to_have_attribute("aria-checked", "true")
    page.locator(".question .primary").click()
    expect(page.locator(".question input[type=password]")).to_have_value("测试回答")
    page.locator(".question .primary").click()
    assert page.evaluate("packets.at(-1)") == {"type": "answer", "token": "test", "answers": ["简短", "测试回答"]}
    send(streamed)
    expect(page.locator(".question")).to_have_count(0)
    page.locator("#project").click()
    send({"type": "page", "cwd": FOLDER, "next": None, "rows": [
        {"title": "正在执行的会话", "updated": 1700000000000, "id": "thread"}]})
    page.locator("#sessions button").click()
    expect(page.locator("#load")).to_be_enabled()
    page.locator("#load").click()
    expect(page.locator("#library")).not_to_be_visible()
    assert page.evaluate("packets.at(-1).type") != "switch"
    send({**sample, "state": {**sample["state"], "threadId": "another"}})
    expect(prompt).to_have_value("不会发往别的会话的草稿")
    print("多窗口状态、当前任务直接返回、追加、问题表单、跨会话草稿隔离通过。")
    picker_and_pictures(page, send, measure, widths)
    running_chat(page, send, measure, widths)
    add_menu(page, send, measure, widths)
    execution_history(page, send, measure, widths)
    supplement_order(page, send)
    assert not errors, errors
    print("Webview 通过，11 档宽度、短窗口、长内容、SSH/WSL、键盘、刷新、断线、工程切换及过期响应。")


def rename_chats(page, send, measure):
    dialog = page.get_by_role('dialog', name='重命名聊天')
    field = page.locator('#chatName')
    save = page.locator('#saveRename')
    draft = page.locator('#prompt')
    current = page.locator('#renameCurrent')
    expect(current).to_be_disabled()
    row = {'id': 'live', 'title': '核对发布记录', 'updated': 1000}
    other = {'id': 'elsewhere', 'title': '生产环境日志', 'updated': 2000, 'project': '/other', 'activity': {}}
    state = {**SNAPSHOT['state'], 'supportsThreadRename': True, 'supportsChatArchive': True, 'supportsThreadDelete': True,
             'supportsSteer': True, 'threadId': 'live',
             'threadTitle': row['title'], 'turnId': 'running', 'running': [row],
             'tasks': [{'id': 'running', 'status': 'inProgress', 'entries': [
                 {'id': 'user', 'kind': 'user', 'text': '请保留消息原文'}]}]}
    snapshot = lambda: send({**SNAPSHOT, 'state': state, 'projectKey': 'rename'})
    snapshot()
    draft.fill('不要发送的草稿')
    expect(page.locator('#title')).to_have_text(row['title'])
    measure(240, 560, ',#renameCurrent')
    assert page.locator('#title').bounding_box()['width'] >= 32
    expect(page.locator('#activeChats')).to_have_accessible_name('1 个执行中')
    current.click()
    expect(field).to_have_value(row['title'])
    assert field.evaluate('el=>el.selectionStart===0 && el.selectionEnd===el.value.length')
    expect(save).to_be_disabled()
    field.fill('   ')
    expect(save).to_be_disabled()
    field.fill('  发布计划 🚀  ')
    snapshot()
    expect(field).to_have_value('  发布计划 🚀  ')
    measure(240, 560, ',#renameDialog')
    measure(375, 660, ',#renameDialog')
    assert dialog.bounding_box()['height'] < 200
    if os.getenv('RC_UI_SHOTS'):
        page.screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], 'rename.png'))
    field.dispatch_event('keydown', {'key': 'Enter', 'isComposing': True})
    assert page.evaluate("packets.every(p=>p.type!=='rename')")
    field.press('Enter')
    request = page.evaluate('packets.at(-1)')
    assert request['type'] == 'rename' and request['threadId'] == 'live' and request['name'] == '发布计划 🚀'
    expect(save).to_be_disabled()
    reply = lambda data, problem=None: send({'type': 'renameResult', 'requestId': data['requestId'],
                                               'threadId': data['threadId'], 'error': problem})
    reply(request, '写入失败')
    expect(dialog).to_contain_text('写入失败')
    expect(page.locator('#title')).to_have_text(row['title'])
    expect(field).to_have_value('  发布计划 🚀  ')
    save.click()
    retry = page.evaluate('packets.at(-1)')
    reply(request)
    expect(dialog).to_be_visible()
    reply(retry)
    expect(dialog).to_be_hidden()
    expect(page.locator('#title')).to_have_text(request['name'])
    expect(page.locator('#timeline')).to_contain_text('请保留消息原文')
    expect(draft).to_have_value('不要发送的草稿')
    row['title'] = state['threadTitle'] = request['name']
    snapshot()

    page.locator('#history').click()
    page.locator('#quickAll').click()
    req = page.evaluate("packets.filter(p=>p.type==='browse' && p.requestId).at(-1)")
    send({'type': 'chatHistory', 'all': True, 'requestId': req['requestId'], 'rows': [row, other], 'next': None})
    first = page.locator('#quickList .recent').first
    for width in (240, 375):
        measure(width, 520, ',#quick,#quickTools,#quickFilter,#quickList,.chat-row,.recent,#importChat')
    expect(page.locator('#quickList .rename-chat + .delete-chat').first).to_be_disabled()
    expect(page.locator('#quickList .delete-chat').last).to_be_disabled()
    export = page.locator('#quickList .rename-chat + .delete-chat + .export-chat').first
    expect(export).to_have_accessible_name('导出聊天 · ' + other['title'])
    export.click()
    assert page.evaluate('packets.at(-1)') == {'type': 'exportChat', 'threadId': other['id'], 'fromHistory': True}
    expect(draft).to_have_value('不要发送的草稿')
    page.locator('#importChat').click()
    assert page.evaluate('packets.at(-1)') == 'importChat'
    expect(page.locator('#quick')).to_be_visible()
    first.press('F2')
    expect(field).to_have_value(other['title'])
    field.press('Escape')
    expect(dialog).to_be_hidden()
    expect(page.locator('#quick')).to_be_visible()
    first.hover()
    if os.getenv('RC_UI_SHOTS'):
        page.screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], 'rename-list.png'))
    page.locator('#quickList .rename-chat').first.click()
    field.fill('另一工程的新名称')
    save.click()
    foreign = page.evaluate('packets.at(-1)')
    assert foreign['type'] == 'rename' and foreign['fromHistory'] and foreign['threadId'] == other['id']
    reply(foreign)
    expect(first).to_contain_text('另一工程的新名称')
    expect(first.locator('small')).to_have_text('执行中')
    expect(page.locator('#title')).to_have_text(request['name'])
    page.locator('#quickSearch').fill('新名称')
    expect(page.locator('#quickList .recent')).to_have_count(1)
    state['lastRename'] = {'id': 'elsewhere', 'title': '其他窗口改名'}
    snapshot()
    expect(page.locator('#quickList .recent')).to_have_count(0)
    page.locator('#quickSearch').fill('其他窗口')
    expect(first).to_contain_text('其他窗口改名')
    page.locator('#quickCurrent').click()
    req = page.evaluate("packets.filter(p=>p.type==='browse' && p.requestId).at(-1)")
    idle = {'id': 'idle', 'title': '删除这个会话', 'updated': 2000}
    send({'type': 'chatHistory', 'all': False, 'requestId': req['requestId'], 'rows': [row, idle], 'next': None})
    page.locator('#quickSearch').fill('')
    remove = page.locator('#quickList .rename-chat + .delete-chat').first
    expect(remove).to_have_accessible_name('删除聊天 · 删除这个会话')
    await_confirmation = {'type': 'deleteChat', 'threadId': idle['id'], 'fromHistory': True}
    remove.click()
    assert page.evaluate('packets.at(-1)') == await_confirmation
    expect(first).to_contain_text(idle['title'])
    send({'type': 'chatDeleted', 'threadId': idle['id']})
    expect(page.locator('#quickList .recent')).to_have_count(1)
    expect(first).to_contain_text(row['title'])
    expect(page.locator('#quick')).to_be_visible()
    page.keyboard.press('Escape')
    expect(draft).to_have_value('不要发送的草稿')

    page.locator('#project').click()
    send({'type': 'page', 'cwd': FOLDER, 'rows': [row, idle], 'next': None})
    expect(page.locator('#sessions .delete-chat')).to_have_count(1)
    expect(page.locator('#sessions .delete-chat')).to_be_disabled()
    page.locator('#sessions .export-chat').click()
    assert page.evaluate('packets.at(-1)') == {'type': 'exportChat', 'threadId': row['id'], 'fromHistory': False}
    page.locator('#sessions .rename-chat').click()
    field.fill('取消改名')
    page.locator('#cancelRename').click()
    expect(page.locator('#library')).to_be_visible()
    expect(page.locator('#sessions .session')).to_contain_text(request['name'])
    other['activity'] = None
    send({'type': 'page', 'cwd': FOLDER, 'rows': [other], 'next': None})
    page.locator('#sessions .session').last.click()
    send({'type': 'preview', 'cwd': FOLDER, 'threadId': other['id'], 'tasks': [], 'next': None})
    expect(page.locator('#load')).to_be_enabled()
    page.locator('#sessions .delete-chat').last.click()
    assert page.evaluate('packets.at(-1)') == {'type': 'deleteChat', 'threadId': other['id'], 'fromHistory': False}
    state['lastDeleted'] = other['id']
    snapshot()
    expect(page.locator('#sessions .session')).to_have_count(1)
    expect(page.locator('#load')).to_be_disabled()
    expect(page.locator('#preview')).not_to_contain_text(other['id'])
    page.locator('#close').click()
    send(SNAPSHOT)
    print('标题、搜索和草稿保留，执行中禁删、删除后清空预览及过滤过期列表通过。')


def picker_and_pictures(page, send, measure, widths):
    # 模拟不同路径的图片请求，使用本地样例通过 VS Code 消息通道返回图片。
    image = Path(__file__).parent / 'fixtures' / '示例.png'
    data = base64.b64encode(image.read_bytes()).decode('ascii')
    names = ['本地WSL', '本地SSH', '远程WSL', '远程SSH']
    paths = [f"{FOLDER}/截图/共享-{name}.png" for name in names]
    links = [f"![{name}](<{path}>)" for name, path in zip(names, paths)]
    text = ("### 测试图片\n\n| Windows 本地连接 WSL | Windows 本地连接 SSH |\n"
            "|---|---|\n| " + " | ".join(links[:2]) + " |\n| Remote WSL | Remote SSH |\n| "
            + " | ".join(links[2:]) + " |")
    model = {"id": "gpt-6.3-astra", "name": "GPT-6.3-Astra", "isDefault": True, "defaultEffort": "medium",
             "efforts": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
             "tiers": [{"id": "priority", "name": "Fast", "description": "速度更快，用量增加"}]}
    simple = {"id": "single", "name": "单档模型", "efforts": ["medium"], "defaultEffort": "medium"}
    task = {"id": "turn-img", "status": "completed", "entries": [
        {"id": "entry-img", "kind": "assistant", "text": text}]}
    state = {**SNAPSHOT["state"], "threadId": "thread-img", "tasks": [task], "model": model["id"],
             "effort": "max", "serviceTier": None, "supportsServiceTier": True, "supportsImages": True}
    page.set_viewport_size({"width": 840, "height": 915})
    send({**SNAPSHOT, "state": state})
    send({"type": "models", "models": [model, simple], "defaults": {"model": model["id"], "effort": "high"}})
    requests = "packets.filter(p=>p.type==='picture')"

    def wait_request(count):
        # Playwright 的 wait_for_function 重试时使用 eval，真实 Webview 的 nonce 策略会阻止它。
        # 用测试进程轮询消息队列，保持 CSP 不变，同时让渲染线程执行 IntersectionObserver。
        deadline = time.monotonic() + 3
        while page.evaluate(requests + ".length") < count:
            assert time.monotonic() < deadline, (count, page.evaluate(requests))
            page.wait_for_timeout(30)
        return page.evaluate(requests + ".at(-1)")

    def picture(count, preview=False):
        req = wait_request(count)
        assert 'source' not in req and 'path' not in req
        assert req['entryId'] == 'entry-img' and req['turnId'] == 'turn-img' and req['preview'] == preview
        assert req['index'] in range(len(paths))
        page.evaluate("""([id,s])=>dispatchEvent(new MessageEvent('message',{data:{type:'picture',requestId:id,
            mime:'image/png',bytes:Uint8Array.from(atob(s),c=>c.charCodeAt(0)).buffer}}))""", [req['requestId'], data])

    for n in range(1, 5):
        picture(n)
    thumbs = page.locator('#timeline table .picture-thumbnail img')
    expect(thumbs).to_have_count(4)
    assert thumbs.evaluate_all("imgs=>imgs.every(i=>i.complete && i.naturalWidth && i.src.startsWith('blob:'))")
    send({**SNAPSHOT, "state": state})
    expect(thumbs).to_have_count(4)
    assert page.evaluate(requests + ".length") == 4, '流式刷新不应重复加载'
    for width in widths:
        measure(width, 915, ',#timeline table,.picture-thumbnail')
    measure(840, 915)
    if os.getenv("RC_PICKER_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["RC_PICKER_SHOTS"], '工程图片表格.png'))
    thumbs.first.click()
    expect(page.locator('#pictureViewer')).to_be_visible()
    with page.expect_download() as downloaded:
        page.locator('#downloadPicture').click()
    original = downloaded.value
    assert original.suggested_filename == '共享-本地WSL.png'
    assert Path(original.path()).read_bytes() == base64.b64decode(data)
    page.locator('#pictureCanvas img').click()
    expect(page.locator('#pictureCanvas')).to_have_class('actual')
    page.keyboard.press('Escape')
    expect(page.locator('#pictureViewer')).to_be_hidden()
    print('四个图片请求、中文路径、表格等比缩放、放大、重绘缓存通过。')

    trigger = page.locator('#model')
    menu = page.locator('#modelMenu')
    expect(trigger).to_have_text('GPT-6.3 Astra Max')
    trigger.click()
    expect(menu).to_be_visible()
    expect(page.locator('#effortLabel')).to_have_text('Max')
    expect(page.locator('#effortDots i')).to_have_count(6)
    expect(page.locator('#effort')).to_have_value('4')
    for width in widths:
        measure(width, 740, ',#modelMenu,#modelMain,#effortTrack')
    measure(289, 255, ',#modelMenu')
    measure(600, 760)
    if os.getenv("RC_PICKER_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["RC_PICKER_SHOTS"], '模型与推理强度.png'))
    page.locator('#effort').press('ArrowRight')
    expect(page.locator('#effortLabel')).to_have_text('Ultra')
    page.locator('#effort').press('ArrowLeft')
    page.locator('#pickModel').click()
    page.locator('#modelRows button').filter(has_text="单档模型").click()
    expect(page.locator('#effortTrack')).to_be_hidden()
    expect(page.locator('#speed')).to_be_disabled()
    page.locator('#pickModel').click()
    page.locator('#modelRows button').filter(has_text="GPT-6.3 Astra").first.click()
    slider = page.locator('#effort')
    expect(slider).to_have_value('1')
    rect = slider.bounding_box()
    slider.click(position={'x': 14 + (rect['width']-28)*0.8, 'y': 16})
    expect(slider).to_have_value('4')
    page.locator('#speed').click()
    page.locator('#modelRows button').filter(has_text='快速').click()
    page.keyboard.press('Escape')
    expect(menu).to_be_hidden()
    page.locator('#prompt').fill('按选择的参数提交')
    page.locator('#send').click()
    packet = page.evaluate("packets.at(-1)")
    assert [packet.get(k) for k in ('type', 'model', 'effort', 'serviceTier')] == ['send', model['id'], 'max', 'priority']
    send({'type': 'sent'})
    send({**SNAPSHOT, 'state': {**state, 'turnId': 'busy', 'effort': 'high'}})
    expect(trigger).to_be_disabled()
    expect(trigger).to_have_text('GPT-6.3 Astra 高')
    send({**SNAPSHOT, 'state': state})
    print('模型浮层、动态档位、键盘、点击、切换模型、快速模式、发送参数、跨窗口设置同步通过。')

    page.locator('#project').click()
    send({"type": "page", "cwd": FOLDER, "next": None, "rows": [
        {"title": "图片预览", "updated": 1700000000000, "id": "preview-img"}]})
    page.locator('#sessions button').click()
    send({"type": "preview", "cwd": FOLDER, "threadId": "preview-img", "tasks": [task], "next": None})
    for n in range(5, 9):
        if n > 6:
            page.locator('#preview').evaluate("el=>el.scrollTop=el.scrollHeight")
        picture(n, True)
    expect(page.locator('#preview .picture-thumbnail img')).to_have_count(4)
    page.locator('#preview .picture-thumbnail').first.click()
    expect(page.locator('#pictureViewer')).to_be_visible()
    page.locator('#closePicture').click()
    expect(page.locator('#library')).to_be_visible()
    page.locator('#close').click()
    blocked = {"kind": "assistant", "id": "entry-img", "text":
               "![外链](https://example.org/image.png)\n\n`![代码](pic.png)`\n\n![已删除](missing.png)"}
    send({**SNAPSHOT, 'state': {**state, 'tasks': [{**task, 'entries': [blocked]}]}})
    req = wait_request(9)
    assert req["index"] == 1
    send({"type": "picture", "requestId": req['requestId'], "error": "文件不存在"})
    expect(page.locator('#timeline')).to_contain_text("已删除 · 文件不存在")
    expect(page.locator('#timeline img')).to_have_count(0)
    expect(page.locator('#alert')).to_be_hidden()
    print('历史页图片、嵌套预览、外链拦截、代码块和缺失文件提示通过。')

    address = 'http://192.168.10.180:18853/'
    deployment = {**task, 'entries': [
        {'kind': 'user', 'id': 'entry-user', 'text': '测试 192.168.10.180:18853'},
        {'kind': 'assistant', 'id': 'entry-url', 'text':
         '一、部署版本\n- 管理界面：' + address + '\n- [控制台](' + address + 'app?x=1&y=2#home)'}]}
    send({**SNAPSHOT, 'state': {**state, 'tasks': [deployment]}})
    links = page.locator('#timeline .address-link')
    expect(links).to_have_count(3)
    forwards = page.locator('#timeline .address-forward')
    expect(forwards).to_have_count(3)
    assert forwards.evaluate_all("buttons=>buttons.every(b=>b.previousElementSibling.matches('.address-link') && b.textContent==='通过端口转发打开')")
    for width in widths:
        measure(width, 800, ',#timeline .user .content,#timeline .markdown,#timeline .address-forward')
    measure(840, 915)
    assert not page.evaluate('packets.some(p => p.type === "openAddress")')
    links.first.click()
    assert page.evaluate('packets.at(-1).entryId') == 'entry-user'
    links.nth(1).press('Enter')
    assert page.evaluate('packets.at(-1)') == {'type': 'openAddress', 'address': address, 'index': 0,
        'entryId': 'entry-url', 'turnId': task['id'], 'threadId': state['threadId'], 'preview': False}
    links.last.click()
    assert page.evaluate('packets.at(-1).address') == address + 'app?x=1&y=2#home'
    forwards.nth(1).click()
    assert page.evaluate('packets.at(-1)') == {'type': 'openAddress', 'address': address, 'index': 0,
        'entryId': 'entry-url', 'turnId': task['id'], 'threadId': state['threadId'], 'preview': False, 'forward': True}
    forwards.last.press('Enter')
    assert page.evaluate('packets.at(-1).forward && packets.at(-1).address') == address + 'app?x=1&y=2#home'

    def show_links(text):
        entry = {'kind': 'assistant', 'id': 'entry-ports', 'text': text}
        send({**SNAPSHOT, 'state': {**state, 'tasks': [{**task, 'entries': [entry]}]}})

    show_links('已部署测试版本。\n\n管理页面：' + address + '  \n镜像版本：demo-1.2.3')
    expect(forwards).to_have_count(1)
    if os.getenv('RC_UI_SHOTS'):
        for width in [320, 680]:
            measure(width, 800)
            page.locator('#timeline .assistant').screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], 'ip-' + str(width) + '.png'))
        measure(840, 915)
    show_links('[域名](https://example.com) [192.168.1.1](https://example.org) localhost:8080 '
               '[服务](https://203.0.113.2:8443) `http://[::1]:9090`\n\n~~~\nhttp://127.0.0.1:9000/\n~~~')
    expect(links).to_have_count(3)
    expect(forwards).to_have_count(2)
    expect(forwards.first).to_have_attribute('title', '通过端口转发打开 · https://203.0.113.2:8443/')
    expect(forwards.last).to_have_attribute('title', '通过端口转发打开 · http://[::1]:9090/')
    print('IP 链接保留打开菜单，旁边的按钮可以点击或按 Enter 直接请求转发，不影响域名和代码块。')

    linked = {**task, 'entries': [{'kind': 'assistant', 'id': 'entry-img', 'text':
              '[查看折叠效果](/demo/remote-codex/.tmp/命令与历史折叠示例.png) · [查看展开效果](<截图/展开 效果.png>)'}]}
    send({**SNAPSHOT, 'state': {**state, 'tasks': [linked]}})
    links = page.locator('#timeline .picture-link')
    expect(links).to_have_count(2)
    assert not links.first.get_attribute('data-key')
    assert page.evaluate(requests + '.length') == 9
    links.first.click()
    assert wait_request(10)['index'] == 0
    picture(10)
    expect(page.locator('#pictureViewer')).to_be_visible()
    expect(page.locator('#pictureViewer span')).to_have_text('查看折叠效果')
    page.keyboard.press('Escape')
    links.last.press('Enter')
    req = wait_request(11)
    assert req['index'] == 1
    send({'type': 'picture', 'requestId': req['requestId'], 'error': '文件不存在'})
    expect(links.last).to_have_attribute('title', '文件不存在，点击重试')
    links.last.click()
    picture(12)
    expect(page.locator('#pictureViewer span')).to_have_text('查看展开效果')
    page.locator('#closePicture').click()
    page.locator('#project').click()
    send({'type': 'page', 'cwd': FOLDER, 'next': None, 'rows': [
        {'title': '文字链接', 'updated': 1700000000000, 'id': 'preview-link'}]})
    page.locator('#sessions button').click()
    preview_link = {**linked, 'entries': [*linked['entries'], deployment['entries'][1]]}
    send({'type': 'preview', 'cwd': FOLDER, 'threadId': 'preview-link', 'tasks': [preview_link], 'next': None})
    page.locator('#preview .address-link').first.click()
    assert page.evaluate('packets.at(-1)') == {'type': 'openAddress', 'address': address, 'index': 0,
        'entryId': 'entry-url', 'turnId': task['id'], 'threadId': 'preview-link', 'preview': True}
    page.locator('#preview .address-forward').first.click()
    assert page.evaluate('packets.at(-1)') == {'type': 'openAddress', 'address': address, 'index': 0,
        'entryId': 'entry-url', 'turnId': task['id'], 'threadId': 'preview-link', 'preview': True, 'forward': True}
    page.locator('#preview .picture-link').last.click()
    picture(13, True)
    expect(page.locator('#pictureViewer')).to_be_visible()
    with page.expect_download() as downloaded:
        page.locator('#downloadPicture').click()
    assert downloaded.value.suggested_filename == '展开 效果.png'
    page.locator('#closePicture').click()
    expect(page.locator('#library')).to_be_visible()
    page.locator('#close').click()
    print('文字链接按点击加载，鼠标、键盘、失败重试、历史预览和中文文件名下载通过。')

    snapshot = {**state, 'threadId': 'occupied', 'turnId': None, 'tasks': [task],
                'supportsWriterConflict': True, 'historySnapshot': True}
    stored = {**snapshot, 'writerConflict': True, 'notice': '当前显示只读历史。'}
    observing = {**snapshot, 'tasks': [{**task, 'status': 'inProgress'}]}
    send({**SNAPSHOT, 'remote': 'wsl', 'state': observing})
    expect(page.locator('#connection')).to_have_text('WSL · 同步中')
    expect(page.locator('#timeline')).to_contain_text('另一端执行中')
    expect(page.locator('#interrupt')).to_be_hidden()
    expect(page.locator('#prompt')).to_be_enabled()
    page.locator('#prompt').fill('等待对方执行完毕')
    expect(page.locator('#send')).to_be_disabled()
    for w in [240, 290, 320, 700]:
        measure(w, 640)
    send({**SNAPSHOT, 'state': snapshot})
    expect(page.locator('#prompt')).to_have_value('等待对方执行完毕')
    expect(page.locator('#send')).to_be_enabled()
    page.locator('#toggle').click()
    expect(page.locator('#info')).to_contain_text('尚未占用写入权')
    page.keyboard.press('Escape')
    page.locator('#prompt').fill('另一端占用时保留的跟进内容')
    page.locator('#send').click()
    send({**SNAPSHOT, 'state': stored})
    send({'type': 'failure', 'message': stored['notice']})
    expect(page.locator('#timeline .turn')).to_have_count(1)
    expect(page.locator('#alert')).to_contain_text('只读历史')
    expect(page.locator('#startInTerminal')).to_be_hidden()
    for control in ['prompt', 'send', 'mode', 'model']:
        expect(page.locator('#' + control)).to_be_disabled()
    expect(page.locator('#new')).to_be_enabled()
    expect(page.locator('#history')).to_be_enabled()
    retry = page.locator('#retryThread')
    expect(retry).to_have_text('刷新记录')
    retry.click()
    expect(retry).to_be_disabled()
    assert page.evaluate("packets.at(-1)") == {'type': 'switch', 'threadId': 'occupied'}
    send({**SNAPSHOT, 'state': stored})
    send({'type': 'switched'})
    expect(retry).to_be_enabled()
    retry.click()
    send({**SNAPSHOT, 'state': {**stored, 'writerConflict': False, 'notice': ''}})
    send({'type': 'switched'})
    expect(retry).to_be_hidden()
    expect(page.locator('#prompt')).to_be_enabled()
    expect(page.locator('#prompt')).to_have_value('另一端占用时保留的跟进内容')
    sent = page.evaluate('packets.filter(p => p.type === "send").length')
    message = page.locator('#timeline article.assistant').last
    message.locator('[aria-label="复制"]').click()
    raw = page.evaluate('packets.at(-1)')
    assert raw == {'type': 'copy', 'text': task['entries'][-1]['text']}
    expect(page.locator('#pasteQuote, [aria-label="复制为引用"]')).to_have_count(0)
    expect(page.locator('#prompt')).to_have_value('另一端占用时保留的跟进内容')
    assert page.evaluate('packets.filter(p => p.type === "send").length') == sent
    print('仅保留手动复制原文，草稿不变。')
    page.locator('#prompt').fill('')
    print('其他后台写入时可查看只读历史，重新接续后恢复输入。')

    count = page.evaluate(requests + '.length')
    analysis = {"id": "v-tool", "status": "inProgress", "entries": [
        {"id": "img-tool", "kind": "tool", "text": "查看图片", "pictures": [{"name": "分析 #%.png"}]}]}
    send({**SNAPSHOT, 'state': {**state, 'threadId': 'tool-t', 'turnId': 'v-tool', 'tasks': [analysis]}})
    req = wait_request(count + 1)
    assert req['itemPicture'] and req['entryId'] == 'img-tool'
    assert 'path' not in req and 'source' not in req
    page.evaluate("""([id,s])=>dispatchEvent(new MessageEvent('message',{data:{type:'picture',requestId:id,
        mime:'image/png',bytes:Uint8Array.from(atob(s),c=>c.charCodeAt(0)).buffer}}))""", [req['requestId'], data])
    page.locator('#timeline .progress .image-step img').click()
    with page.expect_download() as downloaded:
        page.locator('#downloadPicture').click()
    assert downloaded.value.suggested_filename == '分析 #%.png'
    assert Path(downloaded.value.path()).read_bytes() == base64.b64decode(data)
    page.locator('#closePicture').click()
    print('运行中的工具图片可放大并下载原始文件。')

    count = page.evaluate(requests + '.length')
    outside = {**task, 'entries': [{'kind': 'assistant', 'id': 'entry-img', 'text': '![测试图片](../frames.png)'}]}
    send({**SNAPSHOT, 'state': {**state, 'tasks': [outside], 'supportsRecordedImages': True}})
    req = wait_request(count + 1)
    assert not req.get('clicked')
    send({'type': 'picture', 'requestId': req['requestId'], 'error': '工程外图片，点击查看', 'outside': True})
    prompt = page.locator('#timeline .picture-status')
    expect(prompt).to_contain_text('工程外图片，点击查看')
    prompt.click()
    assert wait_request(count + 2)['clicked']
    picture(count + 2)
    expect(page.locator('#pictureViewer')).to_be_visible()
    page.locator('#closePicture').click()
    print('回复里的工程外图片在点击后才读取并打开。')


def execution_history(page, send, measure, widths):
    last = lambda: page.evaluate("packets.at(-1)")
    base = {**SNAPSHOT['state'], 'threadId': 'long', 'turnId': 'live', 'running': [], 'pid': 18,
            'supportsHistoryPages': True, 'earlierTurns': True, 'historyCursor': 'p1'}
    def message(i, role, text):
        return {'kind': role, 'text': text, 'id': i}

    def command(i, status='completed'):
        return {**message(str(i), 'command', 'npm run test:ui -- ' + str(i) + 'x'*155),
                'output': 'result ' + str(i), 'status': status}

    def old(i):
        return {'id': str(i), 'status': 'completed', 'startedAt': 1735689600 + i * 180, 'entries': [
            message('u', 'user', '检查第 ' + str(i) + ' 轮测试结果'), command(1), command(2),
            message('a', 'assistant', '第 ' + str(i) + ' 轮已完成')]}

    steps = [message('u', 'user', '检查测试结果并修复失败的用例'),
             {**message('m', 'assistant', '正在核对改动和各平台的测试结果。'), 'phase': 'commentary'},
             *[command(i, 'failed' if i == 4 else 'completed') for i in range(18)], command(18, 'inProgress')]
    task = {'id': 'live', 'status': 'inProgress', 'entries': steps}
    live = {**SNAPSHOT, 'state': {**base, 'tasks': [old(3), old(4), task]}}
    send(live)
    turns = page.locator('#timeline .history-turn')
    active = page.locator('#timeline section.turn')
    group = active.locator('.commands')
    expect(turns).to_have_count(2)
    expect(turns.first.locator('.assistant')).to_have_count(0)
    expect(group.locator(':scope > summary')).to_contain_text('已运行 18 条命令')
    expect(group.locator(':scope > summary')).to_contain_text('1 条失败')
    expect(group.locator('.operation')).to_have_count(0)
    expect(active.locator('.progress > .operation')).to_contain_text('执行中')
    for width in widths:
        measure(width, 660, ',.history-turn,.history-turn summary,.commands,.commands summary,.operation,.operation summary')
    measure(460, 560)
    if os.getenv('RC_UI_SHOTS'):
        page.screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], '运行记录.png'))
    group.locator(':scope > summary').click()
    expect(group.locator('.operation')).to_have_count(18)
    group.locator('.operation > summary').nth(4).click()
    expect(group.locator('pre')).to_contain_text('result 4')
    steps[-1]['status'] = 'completed'
    send(live)
    expect(group.locator('pre')).to_be_visible()
    expect(group.locator('.operation')).to_have_count(19)
    group.locator(':scope > summary').press('Enter')
    send(live)
    expect(group.locator('.operation')).to_have_count(0)
    active.locator('.progress > summary').click()
    send(live)
    expect(group).to_be_hidden()
    turns.first.locator(':scope > summary').click()
    expect(turns.first.locator('.assistant')).to_contain_text('第 3 轮已完成')
    turns.first.locator('.commands > summary').click()
    send(live)
    expect(turns.first.locator('.operation')).to_have_count(2)
    turns.first.locator(':scope > summary').click()
    send(live)
    expect(turns.first.locator('.assistant')).to_have_count(0)
    page.locator('#toggle').click()
    page.locator('#tasks .task').last.click()
    expect(turns.first.locator('.assistant')).to_be_visible()
    load = page.locator('#timeline > .history-page button')
    load.click()
    one = last()
    assert one['type'] == 'turnHistory' and one['cursor'] == 'p1'
    expect(load).to_be_disabled()
    send({**one, 'error': '暂时不可用'})
    expect(load).to_have_text('重试')
    expect(page.locator('#alert')).to_be_hidden()
    load.click()
    two = last()
    assert two['requestId'] != one['requestId']
    send({**one, 'next': None, 'tasks': [old(0)]})
    send({**two, 'next': 'p2', 'tasks': [old(4)]})
    three = last()
    assert three['cursor'] == 'p2'
    expect(turns.first).to_contain_text('第 3 轮')
    long = {**old(2), 'title': '较长的构建步骤', 'entries': [command(3)], 'earlierEntries': True}
    send({**three, 'next': 'p3', 'tasks': [old(1), long, old(3)]})
    expect(turns).to_have_count(4)
    expect(turns.nth(2).locator('.assistant')).to_be_visible()
    expect(page.locator('#count')).to_have_text('5')
    assert page.locator('#scroll').evaluate('el => el.scrollTop') == 0
    card = turns.nth(1)
    card.locator(':scope > summary').click()
    expect(card).to_contain_text('正在读取执行记录')
    expect(card.locator('.history-page button')).to_have_count(0)
    req = last()
    assert (req['type'], req['turnId'], req['before'], req['cursor']) == ('entryHistory', '2', '3', None)
    send({**req, 'entries': [], 'next': 'older-items'})
    req = last()
    assert req['cursor'] == 'older-items'
    send({**req, 'entries': [command(2)], 'next': 'first-items'})
    req = last()
    assert req['cursor'] == 'first-items'
    send({**req, 'entries': [message('q', 'user', '完整的早期提问'), command(1)], 'next': None})
    expect(card.locator('.user')).to_contain_text('完整的早期提问')
    expect(card.locator('.history-page')).to_have_count(0)
    expect(card.locator('.commands > summary')).to_contain_text('已运行 3 条命令')
    card.locator(':scope > summary').click()
    card.locator(':scope > summary').click()
    expect(card.locator('.user')).to_contain_text('完整的早期提问')
    assert last() == req
    card.locator('.commands > summary').click()
    card.locator('.operation > summary').first.click()
    send(live)
    expect(card.locator('pre')).to_contain_text('result 1')
    measure(289, 600, ',.history-turn,.commands,.operation,.operation summary,.operation pre')
    load.click()
    stale = last()
    # 工程有其他会话在工作。切到旧记录或当前任务都不应在输入框上方重复提醒。
    for thread in ['other', 'long']:
        send({**SNAPSHOT, 'needsUpgrade': True, 'state': {**base, 'threadId': thread, 'turnId': None,
              'cli': {'source': 'extension', 'version': '0.180.0-alpha.5.1'},
              'running': [{'id': 'background', 'title': '后台任务'}], 'tasks': [old(7)]}})
        expect(page.locator('#settingsNote')).to_be_hidden()
        expect(page.locator('#info dl')).to_contain_text('等待整个工程空闲后自动更新')
        expect(page.locator('#info dl')).to_contain_text('0.180.0-alpha.5.1')
        expect(page.locator('#info dl')).to_contain_text('标准 Codex 插件 · 自动跟随')
    send({**stale, 'tasks': [old(0)], 'next': None})
    expect(turns).to_have_count(0)
    send({**SNAPSHOT, 'upgrading': True, 'state': None})
    expect(page.locator('#settingsNote')).to_contain_text('正在更新')
    send(live)
    expect(page.locator('#settingsNote')).to_be_hidden()
    expect(page.locator('#info dl')).not_to_contain_text('服务更新')
    expect(group).to_be_visible()
    print('命令折叠、失败统计、历史轮次和单轮分页、重试、迟到响应、任务跳转和工程更新状态通过。')


def supplement_order(page, send):
    entries = [
        {'id': 'u1', 'kind': 'user', 'text': '检查部署'},
        {'id': 'm1', 'kind': 'assistant', 'phase': 'commentary', 'text': '正在检查环境'},
        {'id': 'u2', 'kind': 'user', 'text': '在测试机上验证', 'status': 'queued'},
        {'id': 'c1', 'kind': 'command', 'text': 'uname -m', 'status': 'inProgress'},
    ]
    task = {'id': 'v1', 'status': 'inProgress', 'entries': entries}
    state = {**SNAPSHOT['state'], 'threadId': 'steering', 'turnId': 'v1', 'tasks': [task]}
    turn = page.locator('#timeline .turn')
    messages = turn.locator('.content, .markdown, .operation > summary code, .commands > summary b')
    heading = turn.locator('.progress > summary')
    send({**SNAPSHOT, 'state': state})
    expect(turn.locator('.supplement')).to_contain_text('已发送，等待接收')
    expect(messages).to_have_text(['检查部署', '正在检查环境', '在测试机上验证', 'uname -m'])

    entries[2].pop('status')
    entries[3]['status'] = 'completed'
    entries.extend([
        {'id': 'c2', 'kind': 'command', 'text': 'docker info', 'status': 'completed'},
        {'id': 'u3', 'kind': 'user', 'text': 'amd64 版本'},
        {'id': 'c3', 'kind': 'command', 'text': 'docker version', 'status': 'completed'},
        {'id': 'm2', 'kind': 'assistant', 'phase': 'commentary', 'text': '架构已确认'},
    ])
    send({**SNAPSHOT, 'state': state})
    order = ['检查部署', '正在检查环境', '在测试机上验证', '已运行 2 条命令', 'amd64 版本', 'docker version', '架构已确认']
    expect(messages).to_have_text(order)
    expect(turn.locator('.supplement')).to_contain_text(['已追加', '已追加'])
    heading.click()
    expect(turn.locator('.commands')).to_be_hidden()
    expect(turn.locator('.supplement').first).to_be_visible()
    heading.click()
    expect(messages).to_have_text(order)

    entries.append({'id': 'a', 'kind': 'assistant', 'phase': 'final_answer', 'text': '验证完成'})
    task['status'] = 'completed'
    send({**SNAPSHOT, 'state': {**state, 'turnId': None}})
    expect(turn.locator('.supplement').last).to_be_visible()
    expect(messages.last).to_be_visible()
    heading.click()
    expect(messages).to_have_text([*order, '验证完成'])
    print('追加消息在接收、命令合并、执行记录折叠和任务完成后保留原顺序。')


def running_chat(page, send, measure, widths):
    last = lambda: page.evaluate("packets.at(-1)")
    mode = page.locator('#mode')
    menu = page.locator('#options')
    model = page.locator('#model')
    prompt = page.locator('#prompt')
    page.emulate_media(color_scheme='dark')
    fresh = {**SNAPSHOT['state'], 'threadId': None, 'turnId': None, 'model': 'gpt-6.3-astra', 'effort': 'max',
             'supportsSettings': True, 'supportsAdd': True, 'supportsQuestionCards': True, 'supportsFirstChoice': True, 'supportsSessionSettings': True,
             'supportsSteer': True, 'supportsServiceTier': True, 'access': 'full', 'running': []}
    send({**SNAPSHOT, 'state': fresh})
    measure(520, 650)
    expect(mode).to_have_text('完全访问')
    expect(model).to_have_text('GPT-6.3 Astra Max')
    mode.click()
    expect(menu).to_be_visible()
    expect(menu.locator('[data-access=full]')).to_have_attribute('aria-pressed', 'true')
    for w in widths:
        measure(w, 550, ',#options,#options button,#mode,#model em')
    measure(289, 240, ',#options,#mode,#model em')
    measure(520, 460)
    if os.getenv('RC_LIVE_SHOTS'):
        page.screenshot(path=os.path.join(os.environ['RC_LIVE_SHOTS'], '审批方式.png'))
    menu.locator('[data-access=auto]').click()
    expect(mode).to_have_text('帮我批准')
    prompt.fill('检查工程中的测试')
    prompt.press('Enter')
    assert last()['type'] == 'send' and last()['access'] == 'auto'
    send({'type': 'sent'})
    now = int(time.time()*1000)
    task = {'id': 'v1', 'status': 'inProgress', 'entries': [
        {'id': 'u1', 'kind': 'user', 'text': '检查工程中的测试'},
        {'id': 'm1', 'kind': 'assistant', 'text': '正在核对测试环境和运行参数。', 'phase': 'commentary'},
        {'id': 'c1', 'kind': 'command', 'text': 'npm test', 'status': 'inProgress'},
        {'id': 'u2', 'kind': 'user', 'text': '也检查 SSH 重连。'}]}
    live = {**fresh, 'threadId': 'a', 'turnId': 'v1', 'tasks': [task], 'access': 'auto',
            'running': [{'id': 'a', 'title': '检查工程中的测试'}, {'id': 'b', 'title': '核对文件变更'}],
            'live': {'model': 'gpt-6.3-astra', 'effort': 'max', 'access': 'auto'}}
    send({**SNAPSHOT, 'state': live})
    expect(page.locator('#new')).to_be_enabled()
    expect(page.locator('#activeChats')).to_have_text('2 个执行中')
    expect(page.locator('.supplement')).to_contain_text('已追加')
    expect(mode).to_be_enabled()
    expect(model).to_be_enabled()
    prompt.fill('继续检查超时回退')
    mode.click()
    menu.locator('[data-access=full]').click()
    packet = last()
    assert packet == {'type': 'settings', 'threadId': 'a', 'turnId': 'v1', 'access': 'full', 'requestId': packet['requestId']}
    live['access'] = 'full'
    send({**SNAPSHOT, 'state': live})
    send({'type': 'settingsResult', 'threadId': 'a', 'requestId': packet['requestId']})
    expect(page.locator('#settingsNote')).to_contain_text('本轮仍为帮我批准，下轮切换为完全访问')
    model.click()
    page.locator('#effort').press('ArrowLeft')
    change = last()
    assert change['type'] == 'settings' and change['effort'] == 'xhigh' and change['turnId'] == 'v1'
    send({'type': 'settingsResult', 'threadId': 'a', 'requestId': change['requestId'], 'error': '当前模型不支持'})
    expect(model).to_have_text('GPT-6.3 Astra Max')
    expect(page.locator('#alert')).to_contain_text('当前模型不支持')
    page.locator('#pickModel').click()
    page.locator('#modelRows button').filter(has_text='单档模型').click()
    picked = last()
    assert picked['type'] == 'settings' and picked['model'] == 'single' and picked['effort'] == 'medium'
    page.keyboard.press('Escape')
    send({'type': 'settingsResult', 'threadId': 'a', 'requestId': picked['requestId'], 'error': '模型不可用'})
    expect(prompt).to_have_value('继续检查超时回退')
    prompt.press('Enter')
    assert last() == {'type': 'steer', 'turnId': 'v1', 'threadId': 'a', 'text': '继续检查超时回退', 'afterEntryId': 'u2'}
    send({'type': 'sent'})
    # 模拟远端时钟快五分钟。必须按服务端时间计算，不能把十秒显示成五分钟。
    now += 300000
    live['serverTime'] = now
    live['running'][1].update({'pending': 'question', 'deadline': now+10000})
    live['approvals'] = [{'token': 'app', 'title': '执行命令', 'turnId': 'v1', 'defaultLabel': '允许本次',
                          'reason': '需要访问工作区外的测试数据。', 'detail': 'npm run test:ssh', 'deadline': now+10000}]
    send({**SNAPSHOT, 'state': live})
    expect(page.locator('.approval .countdown')).to_have_text('10 秒后允许本次')
    expect(page.locator('#otherRequest')).to_contain_text('待回答')
    for w in widths:
        measure(w, 740, ',#activeChats,#otherRequest,#mode,#model em,.approval')
        assert page.locator('#model em').is_visible()
    measure(396, 710)
    if os.getenv('RC_LIVE_SHOTS'):
        page.screenshot(path=os.path.join(os.environ['RC_LIVE_SHOTS'], '运行中会话.png'))
    page.locator('.approval .primary').click()
    assert last() == {'type': 'decide', 'token': 'app', 'decision': 'accept'}
    page.locator('#otherRequest').click()
    assert last() == {'type': 'switch', 'threadId': 'b'}
    live['approvals'] = [{'token': 'q', 'turnId': 'v1', 'questions': [{'question': '选择输出格式',
                          'options': [{'label': '简要'}, {'label': '详细（推荐）'}]}],
                          'autoSelect': True, 'defaultAnswers': ['简要'], 'defaultLabel': '自动提交第 1 项', 'deadline': now+10000}]
    send({**SNAPSHOT, 'state': live})
    expect(page.locator('.choice[aria-checked=true]')).to_have_count(0)
    expect(page.locator('.question .countdown')).to_contain_text('自动提交第 1 项')
    page.locator('.choice').first.press("ArrowDown")
    assert last() == {'type': 'questionInput', 'token': 'q'}
    send({**SNAPSHOT, 'state': live})
    expect(page.locator('.choice').last).to_have_attribute('aria-checked', 'true')
    page.locator('.question textarea').fill('我需要一份摘要和两个例子')
    send({**SNAPSHOT, 'state': {**live, 'approvals': [{**live['approvals'][0], 'deadline': None, 'editing': True}]}})
    expect(page.locator('.question .countdown')).to_contain_text('已取消倒计时')
    assert page.evaluate('packets.filter(p=>p.type==="questionInput" && p.token==="q").length') == 1
    expect(page.locator('.choice[aria-checked=true]')).to_have_count(0)
    page.locator('.question textarea').press('Enter')
    assert last() == {'type': 'answer', 'token': 'q', 'answers': ['我需要一份摘要和两个例子']}
    # MCP 输入只回给当前表单。重复快照不重建字段，也不能通过标题或链接注入网页内容。
    form = {'token': 'form1', 'title': 'MCP · demo', 'turnId': 'v1', 'reason': '<img src="no-external">',
            'form': {'fields': [
                {'type': 'string', 'key': 'who', 'title': '姓名', 'required': True},
                {'type': 'integer', 'key': 'count', 'title': '数量', 'required': True, 'min': 1, 'max': 10},
                {'type': 'boolean', 'key': 'flag', 'title': '启用', 'required': True},
                {'type': 'array', 'key': 'keys', 'title': '分组', 'required': True,
                 'choices': [{'value': 'one', 'label': '第一组'}, {'value': 'two', 'label': '第二组'}]}]}}
    def show_request(item):
        send({**SNAPSHOT, 'state': {**live, 'approvals': [item]}})
    show_request(form)
    expect(page.locator('.elicitation img')).to_have_count(0)
    page.locator('.elicitation [aria-label="姓名"]').fill('测试')
    show_request(form)
    expect(page.locator('.elicitation [aria-label="姓名"]')).to_have_value('测试')
    page.locator('.elicitation [aria-label="数量"]').fill('4')
    page.locator('.elicitation [aria-label="启用"]').select_option(label='否')
    page.locator('.elicitation [aria-label="分组"]').select_option(['0', '1'])
    page.locator('.elicitation .primary').click()
    assert last() == {'type': 'elicit', 'action': 'accept', 'token': 'form1', 'values': ['测试', 4, False, ['one', 'two']]}
    show_request({**form, 'token': 'url', 'form': {'url': 'https://example.com/test'}})
    page.locator('.elicitation').get_by_text('在浏览器打开').click()
    assert last() == {'type': 'openElicitation', 'token': 'url'}
    show_request({**form, 'token': 'auth', 'form': {'unsupported': True}})
    expect(page.locator('.elicitation .primary')).to_have_count(0)
    show_request({'token': 'opt', 'title': '执行命令', 'detail': 'echo test', 'options': [
        {'label': '允许本次'}, {'label': '本会话允许', 'confirm': True}, {'label': '取消任务'}]})
    page.locator('.approval').get_by_text('本会话允许').click()
    assert last() == {'type': 'approvalOption', 'token': 'opt', 'index': 1}
    send({'type': 'approvalCancelled', 'token': 'opt'})
    expect(page.locator('.approval button').first).to_be_enabled()
    print('MCP 表单、只读链接、专用验证、审批选项及取消确认通过。')
    task = {'id': 'v1', 'status': 'completed', 'entries': [
        {'kind': 'user', 'id': 'first', 'text': '准备发布扩展'},
        {'kind': 'assistant', 'id': 'second', 'text':
            '有两处需要你在账号页面操作，**不用发送密码或令牌**。\n\n'
            '1. 本机 SSH 已登录 `demo`，但没有建仓权限，目标仓库也未找到。请点 [创建 GitHub 空仓库](https://github.com/new)，'
            '保留预填的私有设置或自行改为公开，先别勾选 README、许可和 .gitignore。已有其他仓库可直接发地址。\n'
            '2. 本机没有微软发布授权。请登录 [Marketplace 管理页](https://marketplace.visualstudio.com/manage)，'
            '创建或选择发布者 `remote-codex-lab`。若想让我直接发布，请在 **Trusted Publishing** 中添加策略，'
            'Owner 填 `demo`，Repository 填 `remote-codex`，Workflow 填 `publish.yml`，Environment 留空。'
            '也可以稍后从该页面上传我打好的 VSIX。\n\n'
            '哪一步完成了都可以告诉我，我会继续处理本地工程。'}]}
    card = {'token': 'reply', 'turnId': 'v1', 'numbered': True, 'questions': [
        {'question': '接下来先处理哪一项？', 'isOther': True,
         'options': [{'label': '创建 GitHub 空仓库', 'description': '保留预填的私有设置。'},
                     {'label': '登录 Marketplace 管理页', 'description': '创建或选择发布者。'}]}],
        'deadline': int(time.time()*1000) + 10000, 'autoSelectMode': 'first', 'defaultLabel': '自动选中第 1 项'}
    def show_card(c):
        send({**SNAPSHOT, 'state': {**fresh, 'tasks': [task], 'threadId': 'a', 'replyCard': c}})
    show_card(card)
    expect(page.locator('.question .countdown')).to_contain_text('自动选中第 1 项')
    choices = page.locator('#timeline .reply-options .choice')
    expect(choices).to_have_count(2)
    expect(page.locator('#approvals .choice')).to_have_count(0)
    expect(page.locator('.question-body')).to_be_hidden()
    expect(page.locator('.reply-options strong')).to_have_text('Trusted Publishing')
    expect(page.locator('.reply-options code')).to_have_count(5)
    link = page.locator('.reply-options a').first
    expect(link).to_have_attribute('href', 'https://github.com/new')
    link.evaluate("a=>a.addEventListener('click',event=>event.preventDefault(),{once:true})")
    link.click()
    expect(page.locator('.choice[aria-checked=true]')).to_have_count(0)
    expect(page.locator('.question .primary')).to_be_disabled()
    for w in widths:
        measure(w, 770, ',.question,.question-body,.choice,.choice-list,.question textarea,.question-footer')
    measure(840, 610)
    page.mouse.move(1, 1)
    if os.getenv('RC_UI_SHOTS'):
        page.locator('#timeline .assistant').screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], '正文选项.png'))
    before = page.evaluate('packets.filter(p=>p.type==="reply" || p.type==="send").length')
    suggestion = {**card, 'deadline': None, 'suggested': ['创建 GitHub 空仓库'], 'note': '已选中第 1 项，确认后发送'}
    show_card(suggestion)
    expect(choices.first).to_have_attribute('aria-checked', 'true')
    expect(page.locator('.question .primary')).to_be_enabled()
    if os.getenv('RC_UI_SHOTS'):
        page.screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], 'reply.png'))
        measure(350, 840)
        page.screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], '窄屏.png'))
    assert page.evaluate('packets.filter(p=>p.type==="reply" || p.type==="send").length') == before
    page.locator('.reply-options strong').click()
    show_card(suggestion)
    expect(choices.last).to_have_attribute('aria-checked', 'true')
    choices.last.press('ArrowUp')
    show_card(suggestion)
    expect(choices.first).to_be_focused()
    page.locator('.question .primary').click()
    assert last() == {'type': 'reply', 'token': 'reply', 'answers': ['创建 GitHub 空仓库']}
    show_card({**card, 'token': 'manual'})
    page.locator('.question textarea').fill('先处理本地工程')
    assert last() == {'type': 'questionInput', 'token': 'manual'}
    show_card({**suggestion, 'token': 'manual'})
    expect(page.locator('.question textarea')).to_have_value('先处理本地工程')
    expect(page.locator('.choice[aria-checked=true]')).to_have_count(0)
    page.locator('.question .primary').click()
    assert last() == {'type': 'reply', 'token': 'manual', 'answers': ['先处理本地工程']}
    show_card({**card, 'token': 'draft'})
    prompt.fill('主输入框的独立草稿')
    assert last() == {'type': 'questionInput', 'token': 'draft'}
    show_card({**card, 'token': 'draft'})
    expect(page.locator('.question .countdown')).to_contain_text('已取消倒计时')
    expect(prompt).to_have_value('主输入框的独立草稿')
    show_card({**card, 'token': 'existing-draft'})
    assert last() == {'type': 'questionInput', 'token': 'existing-draft'}
    page.locator('.question-skip').click()
    assert last() == {'type': 'reply', 'token': 'existing-draft', 'answers': None}
    show_card(None)
    expect(choices).to_have_count(0)
    expect(page.locator('#timeline .markdown ol > li')).to_have_count(2)
    print('正文选择、独立链接、超时首项、改选、输入关闭计时、跳过及草稿保留通过。')
    page.locator('#new').click()
    assert last() == {'type': 'switch', 'threadId': None}
    send({**SNAPSHOT, 'state': {**fresh, 'running': live['running']}})
    send({'type': 'switched'})
    expect(mode).to_have_text('完全访问')
    page.locator('#activeChats').click()
    page.locator('#quickList .recent').filter(has_text='核对文件变更').click()
    assert last() == {'type': 'switch', 'threadId': 'b'}
    # 两轮共八个文件。只统计已完成的修改，第二轮的同名文件必须沿用第一轮的计数。
    changes = [{'path': f'src/module{n}.ts', 'kind': {'type': 'add'}, 'diff': 'export {};\n' * 18}
               for n in range(8)]
    patch = {'path': FOLDER + '/src/module0.ts', 'kind': {'type': 'update'},
             'diff': '@@ -1,19 +1,3 @@\n' + '-a\n' * 19 + '+b\n' * 3}
    def files(i, items, status='completed'):
        return {'id': i, 'kind': 'files', 'text': '', 'changes': items, 'status': status}
    tasks = [{'id': 'v0', 'status': 'completed', 'entries': [files('first', changes)]},
             {'id': 'v1', 'status': 'inProgress', 'entries': [files('last', [patch]), files('failed', [patch], 'declined')]}]
    combined = {**fresh, 'plan': True, 'threadId': 'layout', 'turnId': 'v1', 'tasks': tasks}
    send({**SNAPSHOT, 'remote': 'wsl', 'state': combined})
    expect(page.locator('#changeFiles')).to_have_text('此智能体修改了 8 个文件')
    expect(page.locator('#changeLines')).to_have_text('+147 -19')
    expect(page.locator('#interrupt')).to_be_visible()
    expect(page.locator('#send')).to_be_hidden()
    for w in widths:
        measure(w, 760, ',#changeSummary,.summary-line,#viewChanges,#planMode,#model,#interrupt')
    def save(name):
        if os.getenv('RC_UI_SHOTS'):
            page.locator('footer').screenshot(path=os.path.join(os.environ['RC_UI_SHOTS'], name + '.png'))
    measure(860, 700)
    page.mouse.move(10, 100)
    save('汇总与计划')
    page.locator('#planMode').hover()
    save('悬停关闭计划')
    page.mouse.move(10, 100)
    prompt.fill('请补充测试')
    expect(page.locator('#send')).to_be_visible()
    expect(page.locator('#interrupt')).to_be_hidden()
    save('追加发送')
    page.locator('#viewChanges').click()
    expect(page.locator('#changeList .change')).to_have_count(9)
    page.locator('#changeList .review-file').last.click()
    assert last()=={'type':'openDiff','threadId':'layout','turnId':'v0','entryId':'first','index':0,'preview':False}
    save('查看变更')
    page.locator('#viewChanges').click()
    page.locator('#send').click()
    assert last()=={'type':'steer','threadId':'layout','turnId':'v1','text':'请补充测试','afterEntryId':'failed'}
    send({'type':'sent'})
    expect(page.locator('#interrupt')).to_be_visible()
    page.locator('#interrupt').click()
    assert last()=={'type':'interrupt','threadId':'layout','turnId':'v1'}
    send({**SNAPSHOT, 'state':fresh})
    expect(page.locator('#changeSummary')).to_be_hidden()
    print('跨轮汇总、计划按钮悬停、停止与追加切换通过。')
    print('运行中修改审核、切换模型和强度、回退、补充、倒计时、默认答案、后台会话切换通过。')


def add_menu(page, send, measure, widths):
    # 与截图相同的示例目录仅用于离线视觉测试；扩展代码读真实执行账号。
    fresh = {**SNAPSHOT['state'], 'threadId': None, 'turnId': None, 'model': 'gpt-6.3-astra', 'effort': 'max',
             'supportsSettings': True, 'supportsAdd': True, 'supportsQuestionCards': True, 'supportsFirstChoice': True, 'supportsSessionSettings': True,
             'supportsSteer': True, 'access': 'full', 'running': []}
    send({**SNAPSHOT, 'state': {**fresh, 'access': 'inherit'}, 'projectKey': 'access'})
    expect(page.locator('#mode')).to_have_text('帮我批准')
    send({**SNAPSHOT, 'state': {**fresh, 'access': 'auto', 'workspaceAccess': 'auto'}, 'projectKey': 'access'})
    page.locator('#mode').click()
    expect(page.locator('#inheritAccess')).to_have_count(0)
    expect(page.locator('#options [data-access=auto]')).to_have_attribute('aria-pressed', 'true')
    page.locator('#options [data-access=ask]').click()
    changed = page.evaluate('packets.at(-1)')
    assert changed['type'] == 'workspaceAccess' and changed['access'] == 'ask'
    send({**SNAPSHOT, 'state': {**fresh, 'access': 'ask', 'workspaceAccess': 'ask'}, 'projectKey': 'access'})
    send({'type': 'settingsResult', 'threadId': None, 'requestId': changed['requestId']})
    expect(page.locator('#mode')).to_have_text('请求批准')
    page.locator('#mode').click()
    page.locator('#options [data-access=full]').click()
    changed = page.evaluate('packets.at(-1)')
    send({'type': 'settingsResult', 'threadId': None, 'requestId': changed['requestId'], 'error': '保存失败'})
    expect(page.locator('#mode')).to_have_text('请求批准')
    expect(page.locator('#alert')).to_contain_text('保存失败')
    send({**SNAPSHOT, 'state': fresh, 'projectKey': 'add'})
    latest = lambda key: page.evaluate("key=>packets.filter(p=>p.type===key).at(-1)?.requestId", key)
    last = lambda: page.evaluate("packets.at(-1)")
    def wait_for(expression):
        for _ in range(50):
            if page.evaluate(expression):
                return
            page.wait_for_timeout(40)
        raise AssertionError(expression)
    def answer(kind, items):
        send({'type': kind, 'items': items, 'requestId': latest(kind)})
    def show():
        trigger.click()
        expect(trigger).to_have_attribute('aria-expanded', 'true')
        answer('plugins', plugins)
        answer('apps', apps)
    def shot(name):
        if os.getenv('RC_LIVE_SHOTS'):
            page.screenshot(path=os.path.join(os.environ['RC_LIVE_SHOTS'], name + '.png'))
    plugins = [{'type': 'plugin', 'id': slug + '@test', 'name': name, 'description': detail} for slug, name, detail in [
        ('pages', 'Pages', 'Create and edit pages and spaces'),
        ('work-pets', 'Pets', 'Create and manage ChatGPT pets'),
        ('plugin-management', 'Plugin Management', 'Search and manage plugins.'),
        ('sites', 'Sites', 'Build and deploy websites'),
        ('visualize', 'Visualize', 'Create interactive visuals')]]
    apps = [{'type': 'app', 'id': 'app-' + str(i), 'name': name, 'description': detail}
            for i, (name, detail) in enumerate([
        ('Automations', 'Use Automations to create, update, and list scheduled tasks and reminders.'),
        ('Codex Document Control', 'Discover and control connected document sessions from Codex.'),
        ('Hotline', 'Look up local helpline information for the user based on country inferred from the conversation.')])]
    trigger = page.locator('#add')
    menu = page.locator('#addMenu')
    prompt = page.locator('#prompt')
    chips = page.locator('#attachments .add-chip')
    expect(page.locator('#options [data-access]')).to_have_count(3)
    page.locator('#mode').click()
    expect(page.locator('#options [data-access=full]')).to_have_attribute('aria-pressed', 'true')
    page.keyboard.press('Escape')
    show()
    expect(page.locator('#addMain > button span')).to_have_text(['文件和文件夹', '目标', '计划模式', '绘图'])
    for w in widths:
        measure(w, 555, ',#addMenu,.add-row,#fileSearch')
        assert menu.evaluate("""box=>{const b=box.getBoundingClientRect(), c=document.getElementById('composer').getBoundingClientRect();
            return b.top>=0 && Math.abs(b.bottom+5-c.top)<1 && Math.abs(b.width-c.width)<1 && Math.abs(b.left-c.left)<1}""")
    measure(240, 245, ',#addMenu,.add-row')
    measure(560, 510)
    page.locator('#addSketch').hover()
    shot('添加菜单')
    measure(810, 510)
    menu.evaluate('e=>e.scrollTop=e.scrollHeight')
    page.locator('#apps button').last.hover()
    assert page.locator('#apps button span').last.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
    shot('添加菜单-下拉')
    page.locator('#apps button').first.click()
    expect(chips).to_have_count(1)
    show()
    page.locator('#plugins button').first.click()
    show()
    page.locator('#addPlan').click()
    expect(chips).to_have_count(2)
    plan = page.locator('#planMode')
    expect(plan).to_be_visible()
    expect(plan).to_have_text('计划')
    expect(prompt).to_have_attribute('placeholder', '描述你的任务以生成计划…')
    plan.hover()
    expect(plan.locator('svg')).to_be_hidden()
    assert plan.evaluate("e=>getComputedStyle(e,'::after').content") == '"关闭计划模式"'
    plan.click()
    expect(plan).to_be_hidden()
    show()
    page.locator('#addPlan').click()
    show()
    page.locator('#addFile').click()
    expect(page.locator('#fileNav')).to_be_visible()
    wait_for("packets.some(p=>p.type==='files')")
    folder = {'type': 'folder', 'path': 'src'}
    answer('files', [folder])
    page.locator('#fileResults .add-row').click()
    page.locator('#fileResults button[aria-label="打开 src"]').click()
    wait_for("packets.at(-1).directory==='src'")
    old = latest('files')
    search = page.locator('#fileSearch')
    search.fill('中文')
    wait_for("packets.at(-1).search==='中文'")
    file = {'type': 'file', 'path': 'src/中文示例.txt'}
    answer('files', [file])
    send({'type': 'files', 'requestId': old, 'items': [folder]})
    expect(page.locator('#fileResults')).to_contain_text('中文示例.txt')
    search.press('Enter')
    page.locator('#fileDone').click()
    expect(chips).to_have_count(4)
    show()
    page.locator('#addSketch').click()
    expect(page.locator('#saveSketch')).to_be_disabled()
    box = page.locator('#sketch').bounding_box()
    def draw():
        page.mouse.move(box['x']+10, box['y']+25)
        page.mouse.down()
        page.mouse.move(box['x']+110, box['y']+45, steps=10)
        page.mouse.up()
    draw()
    page.locator('#undoSketch').click()
    expect(page.locator('#saveSketch')).to_be_disabled()
    draw()
    page.locator('#saveSketch').click()
    expect(chips).to_have_count(5)
    prompt.fill('参考草图和工程')
    prompt.press('Enter')
    submitted = last()
    assert submitted['type']=='send' and submitted['plan'] and submitted['access']=='full'
    assert submitted['attachments'][:4] == [{'type': 'app', 'id': 'app-0'}, {'type': 'plugin', 'id': 'pages@test'}, folder, file]
    assert submitted['attachments'][4]['url'].startswith('data:image/png;base64,iVBORw0KGgo')
    assert 'strokes' not in submitted['attachments'][4]
    send({'type': 'failure', 'message': '测试失败，草稿保留'})
    expect(chips).to_have_count(5)
    send({**SNAPSHOT, 'state': {**fresh, 'threadId': 'b'}, 'projectKey': 'add'})
    expect(chips).to_have_count(0)
    send({**SNAPSHOT, 'state': fresh, 'projectKey': 'add'})
    expect(chips).to_have_count(5)
    expect(plan).to_be_visible()
    prompt.press('Enter')
    send({'type': 'sent'})
    expect(chips).to_have_count(0)
    show()
    page.locator('#addGoal').click()
    page.locator('#objective').fill('跟踪测试')
    page.locator('#saveGoal').click()
    assert last()['type']=='goal' and last()['objective']=='跟踪测试'
    active = {**fresh, 'threadId': 'a', 'turnId': 'v1', 'goal': {'objective': '跟踪测试', 'status': 'active'}}
    send({**SNAPSHOT, 'state': active, 'projectKey': 'add'})
    send({'type': 'goalResult'})
    expect(chips).to_contain_text('跟踪测试')
    chips.locator('button').click()
    page.locator('#clearGoal').click()
    assert last()['objective'] is None and last()['threadId']=='a'
    active.pop('goal')
    send({**SNAPSHOT, 'state': active, 'projectKey': 'add'})
    send({'type': 'goalResult'})
    show()
    page.locator('#addPlan').click()
    assert last()['type']=='settings' and last()['plan'] and last()['turnId']=='v1'
    send({'type': 'settingsResult', 'requestId': last()['requestId'], 'threadId': 'a'})
    send({**SNAPSHOT, 'state': {**active, 'plan': True}, 'projectKey': 'add'})
    expect(plan).to_be_visible()
    plan.click()
    assert last()['type']=='settings' and last()['plan'] is False and last()['turnId']=='v1'
    send({'type': 'settingsResult', 'requestId': last()['requestId'], 'threadId': 'a'})
    send({**SNAPSHOT, 'state': active, 'projectKey': 'add'})
    expect(plan).to_be_hidden()
    show()
    search.fill('菜单')
    wait_for("packets.at(-1).search==='菜单'")
    answer('files', [file])
    page.locator('#fileResults .add-row').click()
    page.locator('#send').click()
    assert last()['type']=='steer' and last()['attachments']==[file] and 'plan' not in last()
    send({'type': 'sent'})
    trigger.focus()
    trigger.press('Enter')
    expect(trigger).to_have_attribute('aria-expanded', 'true')
    trigger.press('ArrowDown')
    expect(page.locator('#addFile')).to_be_focused()
    page.keyboard.type('foo')
    expect(search).to_have_value('foo')
    wait_for("packets.at(-1).search==='foo'")
    search.fill('')
    page.keyboard.press('Escape')
    expect(menu).to_be_hidden()
    # 旧服务完成任务前，仍要打开菜单，不能把一次点击直接送到文件选择器。
    legacy = {**SNAPSHOT['state'], 'threadId': 'a', 'turnId': 'v1', 'pid': 123}
    send({**SNAPSHOT, 'state': legacy, 'projectKey': 'legacy'})
    page.locator('#mode').click()
    expect(page.locator('#options [data-access]')).to_have_count(3)
    expect(page.locator('#options [data-access=full]')).to_be_disabled()
    expect(page.locator('#environment')).to_be_hidden()
    page.keyboard.press('Escape')
    trigger.click()
    expect(menu).to_be_visible()
    expect(page.locator('#addGoal')).to_be_disabled()
    expect(page.locator('#addSketch')).to_be_disabled()
    expect(page.locator('#environment')).to_be_hidden()
    page.keyboard.press('Escape')
    send({**SNAPSHOT, 'state': fresh, 'projectKey': 'legacy'})
    expect(page.locator('#environment')).to_be_visible()
    expect(page.locator('#mode')).to_have_text('完全访问')
    show()
    expect(page.locator('#addGoal')).to_be_enabled()
    expect(page.locator('#addSketch')).to_be_enabled()
    page.keyboard.press('Escape')
    print('添加与审批菜单、下拉分组、文件夹和文件搜索、草图、目标、计划、工具提及、草稿恢复和追加通过。')


with sync_playwright() as p:
    with p.chromium.launch() as browser:
        run(browser.new_page(timezone_id="Asia/Shanghai", locale="zh-CN"))
