import { clipboard, Menu, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from "electron";

export interface ContextMenuActions {
  openLinkInNewTab: (url: string) => void;
  openLinkInNewWindow?: (url: string) => void;
}

export function attachPageContextMenu(webContents: WebContents, actions: ContextMenuActions): void {
  webContents.on("context-menu", (_event, params: ContextMenuParams) => {
    const nav = webContents.navigationHistory;
    const tpl: MenuItemConstructorOptions[] = [
      { label: "Back", enabled: nav?.canGoBack?.() ?? false, click: () => nav?.canGoBack?.() && nav.goBack() },
      { label: "Forward", enabled: nav?.canGoForward?.() ?? false, click: () => nav?.canGoForward?.() && nav.goForward() },
      { label: "Reload", click: () => webContents.reload() },
      { type: "separator" },
    ];
    if (params.isEditable) {
      tpl.push({ label: "Cut", enabled: params.editFlags.canCut, role: "cut" }, { label: "Copy", enabled: params.editFlags.canCopy, role: "copy" }, { label: "Paste", enabled: params.editFlags.canPaste, role: "paste" });
    } else if (params.selectionText) {
      tpl.push({ label: "Copy", enabled: params.editFlags.canCopy, role: "copy" });
    }
    if (params.linkURL) {
      tpl.push(
        { type: "separator" },
        { label: "Open Link in New Tab", click: () => actions.openLinkInNewTab(params.linkURL) },
        ...(actions.openLinkInNewWindow ? [{ label: "Open Link in New Window", click: () => actions.openLinkInNewWindow!(params.linkURL) }] : []),
        { label: "Copy Link Address", click: () => clipboard.writeText(params.linkURL) },
        { label: "Save Link As...", click: () => webContents.downloadURL(params.linkURL) },
      );
    }
    if (params.mediaType === "image" && params.srcURL) {
      tpl.push({ type: "separator" }, { label: "Save Image As...", click: () => webContents.downloadURL(params.srcURL) }, { label: "Copy Image Address", click: () => clipboard.writeText(params.srcURL) });
    }
    tpl.push({ type: "separator" }, { label: "Print...", click: () => webContents.print() }, { label: "Inspect Element", click: () => webContents.inspectElement(params.x, params.y) });
    Menu.buildFromTemplate(tpl).popup();
  });
}
