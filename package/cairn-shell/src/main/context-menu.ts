import { clipboard, Menu, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from "electron";

export interface ContextMenuActions {
  openLinkInNewTab: (url: string) => void;
}

export function attachPageContextMenu(
  webContents: WebContents,
  actions: ContextMenuActions,
): void {
  webContents.on("context-menu", (_event, params: ContextMenuParams) => {
    const canGoBack = webContents.navigationHistory?.canGoBack?.() ?? false;
    const canGoForward = webContents.navigationHistory?.canGoForward?.() ?? false;
    const template: MenuItemConstructorOptions[] = [
      {
        label: "Back",
        enabled: canGoBack,
        click: () => {
          if (webContents.navigationHistory?.canGoBack?.()) {
            webContents.navigationHistory.goBack();
          }
        },
      },
      {
        label: "Forward",
        enabled: canGoForward,
        click: () => {
          if (webContents.navigationHistory?.canGoForward?.()) {
            webContents.navigationHistory.goForward();
          }
        },
      },
      {
        label: "Reload",
        click: () => webContents.reload(),
      },
      { type: "separator" },
    ];

    if (params.isEditable) {
      template.push(
        { label: "Cut", enabled: params.editFlags.canCut, role: "cut" },
        { label: "Copy", enabled: params.editFlags.canCopy, role: "copy" },
        { label: "Paste", enabled: params.editFlags.canPaste, role: "paste" },
      );
    } else if (params.selectionText) {
      template.push({ label: "Copy", enabled: params.editFlags.canCopy, role: "copy" });
    }

    if (params.linkURL) {
      template.push(
        { type: "separator" },
        {
          label: "Open Link in New Tab",
          click: () => actions.openLinkInNewTab(params.linkURL),
        },
        {
          label: "Copy Link Address",
          click: () => clipboard.writeText(params.linkURL),
        },
        {
          label: "Save Link As...",
          click: () => webContents.downloadURL(params.linkURL),
        },
      );
    }

    if (params.mediaType === "image" && params.srcURL) {
      template.push(
        { type: "separator" },
        {
          label: "Save Image As...",
          click: () => webContents.downloadURL(params.srcURL),
        },
        {
          label: "Copy Image Address",
          click: () => clipboard.writeText(params.srcURL),
        },
      );
    }

    template.push(
      { type: "separator" },
      {
        label: "Print...",
        click: () => webContents.print(),
      },
      {
        label: "Inspect Element",
        click: () => webContents.inspectElement(params.x, params.y),
      },
    );

    const menu = Menu.buildFromTemplate(template);
    menu.popup();
  });
}
