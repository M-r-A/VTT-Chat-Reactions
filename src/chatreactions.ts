import utils from "./utils";

import createEmojiPleter, { AutocompleteEmojiPleter, EmojiPleter, loadSuggestionData } from "./emojipleter";
import { configurePicker, PickerChoice, togglePicker, windowResized } from "./picker";
import { twemoji } from "./twemoji";
import {
  attachReactionCard,
  formatCount,
  formatReactionTime,
  hideReactionCard,
  readReactedAt,
  sortReactions,
} from "./reaction-card";
import { renderMessageEmojis } from "./message-emojis";
import { isLocalImagePath, isUnicodeEmoji, MAX_REACTION_LENGTH, readReactions } from "./reactions";
import { freeName, nameFromFile } from "./custom-emoji-names";
declare global {
  interface LenientGlobalVariableTypes {
    game: never;
  }
}

let socket;

let chatInputView; // ProseMirror EditorView of the chat input
let emojiPleter: EmojiPleter | undefined;
const emojiDirectories: { directory: string; category: string }[] = [];
// Custom emojis: name (also in `label` and `emoji`), image url, and where they come from (the folder, a pack)
const customEmojis: { label: string; emoji: string; url: string; category: string }[] = [];
// Emoji folders that could not be read (the custom emoji folder, emoji packs): reported once, in the console, when ready
const unreadFolders: string[] = [];
// The emoji data the module ships: the picker's database and the suggestions read it (no CDN)
const EMOJI_DATA_PATH = "modules/chatreactions/data/emoji.json";

Hooks.once("socketlib.ready", () => {
  // Setup Socket Lib for GM ability to add Chat Reactions
  // @ts-ignore
  socket = socketlib.registerModule("chatreactions");
  // The reacting user is the sender as the server reports it (this.socketdata), never the user id in the arguments,
  // which earlier versions trusted and which clients still send
  socket.register("handleReaction", function (this, emoji: string, messageId: string) {
    return handleReaction(emoji, messageId, this?.socketdata?.userId);
  });
});

// Default picker colors. They carry the "#": v13+ cores JSON.parse string settings, so a bare "782e22" would come
// back as the number "7.82e+24".
const PICKER_COLORS = {
  "picker-background": "#d2d2c6",
  "picker-font-color": "#000000",
  "category-active-icon-color": "#782e22",
};

type PickerColor = keyof typeof PICKER_COLORS;

// A stored or entered color as "#rrggbb", or undefined when it is not a hex color (such as "7.82e+24").
// Earlier versions stored the colors without "#".
function normalizeColor(value): string | undefined {
  const hex = String(value?.css ?? value ?? "").replace(/^#/, "");
  return /^[0-9a-f]{6}$/i.test(hex) ? `#${hex.toLowerCase()}` : undefined;
}

// A picker color as 6 hex digits without the "#", falling back to the default. The color field gives a Color on
// v13+ and the stored string on v12.
function pickerColor(key: PickerColor): string {
  let value;
  try {
    value = game.settings.get("chatreactions", key);
  } catch {
    value = undefined;
  }
  return (normalizeColor(value) ?? PICKER_COLORS[key]).slice(1);
}

// Picker colors use the core color field, which shows a color picker in the settings
function registerPickerColor(key: PickerColor, name: string, hint: string) {
  game.settings.register("chatreactions", key, {
    name,
    hint,
    scope: "world",
    config: true,
    type: new (foundry as any).data.fields.ColorField({ nullable: false, initial: PICKER_COLORS[key] }),
    default: PICKER_COLORS[key],
    onChange: (_value, options) => {
      if (!options?.chatReactionsMigration) window.location.reload();
    },
  } as any);
}

// The color field only accepts "#rrggbb". Values stored by earlier versions ("d2d2c6", or "7.82e+24" after the core
// JSON-parsed "782e22") are rewritten once by the active GM, without reloading anyone.
async function migratePickerColors() {
  if (!game.user?.isGM || (game.users as any)?.activeGM !== game.user) return;
  const stored = (game.settings as any).storage.get("world");
  for (const key of Object.keys(PICKER_COLORS) as PickerColor[]) {
    const setting = stored.find((s) => s.key === `chatreactions.${key}`);
    if (!setting) continue;
    let raw = setting._source.value;
    try {
      raw = JSON.parse(raw);
    } catch {
      // stored as plain text
    }
    const value = normalizeColor(raw) ?? PICKER_COLORS[key];
    // The options reach onChange, which then skips the reload; the bundled v9 types do not know this argument
    if (value !== raw) await (game.settings as any).set("chatreactions", key, value, { chatReactionsMigration: true });
  }
}

Hooks.once("init", async () => {
  console.log("===========================♥ Chat  Reactions ♥==========================");

  // Helpers other modules (and the tests) can use: game.modules.get("chatreactions").api
  (game.modules.get("chatreactions") as any).api = { formatCount, formatReactionTime, sortReactions };

  // Go through the active modules to find Emoji Packs to add. Packages are identified by id (name before v10).
  // Packs declare their folder in the emojiPack flag; earlier versions read emojiPacker, which still works.
  game.modules.forEach((module: any) => {
    const packDirectory = module.flags?.emojiPack ?? module.flags?.emojiPacker;
    if (!module.active || !packDirectory) return;
    console.log(`\nChat Reactions found ${module.title}\n`);
    emojiDirectories.push({ directory: `modules/${module.id}${packDirectory}`, category: module.title });
  });

  for (const { directory, category } of emojiDirectories) {
    await loadDirectory(directory, category);
  }

  // The order of Configure Settings: the players' own settings, then the GM's

  // Before 3.0.1 the button was always there and this switch (Compact Emoji Button) chose its look: its value does not
  // say whether to show the button, so it goes
  localStorage.removeItem("chatreactions.compact-emoji-button");
  game.settings.register("chatreactions", "add-emoji-button", {
    name: utils.localize("settings.addEmojiButton.name"),
    hint: utils.localize("settings.addEmojiButton.hint"),
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => {
      window.location.reload();
    },
  });

  // Emoji suggestions: how many, 0 for none. Before 3.0.1 a switch (Enable Emojipleter) turned them off.
  migrateSuggestionSwitch();
  game.settings.register("chatreactions", "emojipleter-max-results", {
    name: utils.localize("settings.emojiSuggestions.name"),
    hint: utils.localize("settings.emojiSuggestions.hint"),
    scope: "client",
    config: true,
    type: Number,
    range: { min: 0, max: 16, step: 1 },
    default: 16,
    onChange: () => {
      window.location.reload();
    },
  });

  game.settings.register("chatreactions", "compact-reaction-button", {
    name: utils.localize("settings.compactReactionButton.name"),
    hint: utils.localize("settings.compactReactionButton.hint"),
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => {
      window.location.reload();
    },
  });

  game.settings.register("chatreactions", "max-recents", {
    name: utils.localize("settings.frequentCount.name"),
    hint: utils.localize("settings.frequentCount.hint"),
    scope: "client",
    config: true,
    type: Number,
    range: { min: 0, max: 32, step: 1 },
    default: 16,
    onChange: () => {
      window.location.reload();
    },
  });

  // Store the custom emoji directory for loading up all them delciious emojis
  game.settings.register("chatreactions", "chat-reactions-directory", {
    name: utils.localize("settings.chatReactionsDirectory.name"),
    hint: utils.localize("settings.chatReactionsDirectory.hint"),
    scope: "world",
    config: true,
    type: String,
    //@ts-ignore -- core renders a folder picker button for this option
    filePicker: "folder",
    default: "",
    onChange: () => {
      window.location.reload();
    },
  });

  registerPickerColor(
    "picker-background",
    utils.localize("settings.pickerBackground.name"),
    utils.localize("settings.pickerBackground.hint"),
  );
  registerPickerColor(
    "picker-font-color",
    utils.localize("settings.pickerText.name"),
    utils.localize("settings.pickerText.hint"),
  );
  registerPickerColor(
    "category-active-icon-color",
    utils.localize("settings.pickerAccent.name"),
    utils.localize("settings.pickerAccent.hint"),
  );

  // The suggestions search the shipped emoji data in memory; the picker's database fills from the same file
  const dataUrl = (foundry.utils as any).getRoute(EMOJI_DATA_PATH);
  const suggestionCount = countSetting(game.settings.get("chatreactions", "emojipleter-max-results"));
  if (suggestionCount > 0) {
    loadSuggestionData(dataUrl);
    emojiPleter = createEmojiPleter(customEmojis, suggestionCount);
  }

  //   --category-button-color

  // --category-button-active-color

  // Allow GM to upload custom emojis
  // game.settings.register("chatreactions", "upload-to-directory", {
  //   name: "Upload Custom Emojis",
  //   hint: "",
  //   scope: "world",
  //   config: true,
  //   //@ts-ignore
  //   type: ImagePicker.Img,
  //   onChange: () => {
  //     window.location.reload();
  //   },
  // });

  const directory = game.settings.get("chatreactions", "chat-reactions-directory") as string;
  if (directory !== "") await loadDirectory(directory, game.i18n.localize("chatreactions.picker.emojiFolder"));

  configurePicker({
    dataUrl,
    customEmojis: customEmojis.map(({ emoji, url, category }) => ({ name: emoji, url, category })),
    // Frequently used: as many as the setting allows, four rows at most
    frequentCount: countSetting(game.settings.get("chatreactions", "max-recents"), 32),
    // The picker follows Foundry's theme; a color changed from its default in the settings wins
    colors: {
      background: customPickerColor("picker-background"),
      text: customPickerColor("picker-font-color"),
      accent: customPickerColor("category-active-icon-color"),
    },
  });
});

/**
 * A count setting (Emoji Suggestions, Frequently Used Emojis): a whole number from 0 (none) to its slider's maximum,
 * as the slider gives. Anything else stored there (out of range, a fraction, text) is brought into range, or gives the
 * default, 16 for both.
 */
function countSetting(value: unknown, max = 16): number {
  const count = Math.round(Number(value));
  return Number.isFinite(count) && value !== null && value !== "" ? Math.max(0, Math.min(max, count)) : 16;
}

/**
 * Enable Emojipleter, a client setting before 3.0.1, merged into Emoji Suggestions: a browser that had turned the
 * suggestions off gets 0 suggestions. Client settings live in localStorage, by "namespace.key", as JSON.
 */
function migrateSuggestionSwitch() {
  const old = localStorage.getItem("chatreactions.emojipleter");
  if (old === null) return;
  localStorage.removeItem("chatreactions.emojipleter");
  if (old === "false") localStorage.setItem("chatreactions.emojipleter-max-results", "0");
}

// A picker color the GM changed from its default, or undefined to follow Foundry's theme
function customPickerColor(key: PickerColor): string | undefined {
  const color = `#${pickerColor(key)}`;
  return color === PICKER_COLORS[key] ? undefined : color;
}

Hooks.once("ready", () => {
  migratePickerColors();

  // Everyone learns about custom emojis (a player may point the GM at the setting), once per connection and only in
  // the console: a notification on every load could not be turned off
  if (game.settings.get("chatreactions", "chat-reactions-directory") === "") {
    console.warn(utils.localize("warnings.noDirectory"));
  }
  // Users who cannot browse files cannot load the custom emoji folder or emoji packs: one console warning for all
  // of them, instead of a notification per folder on every load. Those who can learn which folder is missing.
  if (!unreadFolders.length) return;
  if (!game.user?.can("FILES_BROWSE")) {
    console.warn(
      game.i18n.format("chatreactions.warnings.noFileBrowser", {
        permission: game.i18n.localize("PERMISSION.FilesBrowse"),
      }),
    );
    return;
  }
  for (const folder of unreadFolders) {
    console.warn(game.i18n.format("chatreactions.warnings.folderUnreadable", { folder }));
  }
});

/**
 * Open the picker from a button: a chosen emoji reacts to the message, or, without a message, goes into the chat input
 * (a custom emoji as its :name: code).
 */
function openPicker(button: HTMLElement, message: any = null) {
  togglePicker(button, (choice: PickerChoice) => {
    if (message) socketExecute("url" in choice ? choice.url : choice.unicode, message);
    else insertIntoChatInput("url" in choice ? `:${choice.name}:` : choice.unicode);
  });
}

// Insert text at the cursor of the chat input: a ProseMirror editor in v14, a textarea before
function insertIntoChatInput(text: string) {
  const view = chatInputView;
  if (view) {
    view.dispatch(view.state.tr.insertText(text));
    view.focus();
    return;
  }
  const textarea = document.querySelector<HTMLTextAreaElement>("textarea#chat-message");
  if (!textarea) return;
  textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, "end");
  textarea.focus();
}

async function socketExecute(emoji, message) {
  try {
    await socket.executeAsGM("handleReaction", emoji, message.id, game.user?.id);
  } catch (error) {
    console.log(error);
    if (game.scenes?.["current"] === undefined) {
      ui.notifications?.warn("Please make sure a scene is loaded before reacting to messages");
    } else {
      ui.notifications?.warn("Due to foundry limitations, a GM needs to be online to use chat reactions");
    }
  }
}

// Reactions to a message are applied one after another: each one reads the flag the previous one wrote, so quick
// reactions from several users no longer overwrite each other
const reactionQueues = new Map<string, Promise<void>>();

function handleReaction(emoji: string, sentMessageID: string, user: string | undefined) {
  const previous = reactionQueues.get(sentMessageID) ?? Promise.resolve();
  // A failed write is logged on the GM and does not stop the queue
  const queued = previous
    .then(() => applyReaction(emoji, sentMessageID, user))
    .catch((error) => console.error("Chat Reactions:", error));
  reactionQueues.set(sentMessageID, queued);
  queued.then(() => {
    if (reactionQueues.get(sentMessageID) === queued) reactionQueues.delete(sentMessageID);
  });
  return queued;
}

/** Whether the user sees the message: a whisper only its author and recipients do, the GM always. */
function canSeeMessage(message, user): boolean {
  if (user.isGM) return true;
  const whisper: string[] = message.whisper ?? [];
  const authorId = message.author?.id;
  return whisper.length === 0 || whisper.includes(user.id) || authorId === user.id;
}

/**
 * Whether the GM takes this as a reaction: one unicode emoji, or the image of a custom emoji this GM knows. A user may
 * always take back their own reaction, even one that is no longer valid (a deleted custom emoji, say).
 */
function isValidReaction(emoji: unknown, current: Record<string, string[]>, user: string): emoji is string {
  if (typeof emoji !== "string" || !emoji || emoji.length > MAX_REACTION_LENGTH) return false;
  if (current[emoji]?.includes(user)) return true;
  return isUnicodeEmoji(emoji) || customEmojis.some((custom) => custom.url === emoji);
}

async function applyReaction(emoji: string, sentMessageID: string, user: string | undefined) {
  const sentMessage = game.messages?.get(sentMessageID);
  const reactingUser = game.users?.get(user ?? "");
  if (!sentMessage || !reactingUser) throw new Error(`No message ${sentMessageID} or user ${user}`);
  if (!canSeeMessage(sentMessage, reactingUser))
    throw new Error(`${reactingUser.name} cannot see message ${sentMessageID}`);
  user = reactingUser.id as string;

  // Get Current State of Emojis if it exists
  const currentEmojiState = readReactions(sentMessage);
  if (!isValidReaction(emoji, currentEmojiState, user))
    throw new Error(`Not a reaction: ${String(emoji).slice(0, 40)}`);

  // When each user reacted, kept beside the reactions (GM clock)
  const reactedAt = readReactedAt(sentMessage);

  // Reaction Logic
  if (currentEmojiState[emoji]) {
    if (currentEmojiState[emoji].includes(user)) {
      currentEmojiState[emoji] = currentEmojiState[emoji].filter(function (value) {
        return value != user;
      });
      if (currentEmojiState[emoji].length === 0) {
        delete currentEmojiState[emoji];
      }
      delete reactedAt[emoji]?.[user];
      if (reactedAt[emoji] && Object.keys(reactedAt[emoji]).length === 0) delete reactedAt[emoji];
    } else {
      currentEmojiState[emoji].push(user);
      (reactedAt[emoji] ??= {})[user] = Date.now();
    }
  } else {
    currentEmojiState[emoji] = [user];
    (reactedAt[emoji] ??= {})[user] = Date.now();
  }
  // One update for both flags, so clients never render reactions without their times
  await sentMessage?.update({
    flags: {
      world: { emoji: JSON.stringify(currentEmojiState) },
      chatreactions: { reactedAt: JSON.stringify(reactedAt) },
    },
  } as any);
}

async function loadDirectory(directory: string, category: string) {
  const dir = utils.parseDirectory(directory);
  // v13+ FilePicker is an ApplicationV2 in foundry.applications.apps; v12 has the global one
  const Picker = (foundry as any).applications?.apps?.FilePicker?.implementation ?? FilePicker;
  await Picker.browse(dir.activeSource, dir.current, {
    bucket: dir.bucket,
  })
    .then((fileList) => {
      // Load all the custom emojis from emoji packs
      addToCustomEmojiList(fileList, category);
    })
    .catch(() => {
      unreadFolders.push(directory); // reported once, in the console, when ready
    });
}

// Get all emoji image files from the directory and add them to the picker. Names come from the file names, with only
// the characters a message can hold between colons; a second file of the same name gets _2. The picker shows them
// under their source: the emoji folder or the pack.
function addToCustomEmojiList(fileList, category: string) {
  const taken = new Set<string>(customEmojis.map((emoji) => emoji.emoji.toLowerCase()));
  for (const url of fileList.files as string[]) {
    const name = freeName(nameFromFile(url), taken);
    taken.add(name.toLowerCase());
    customEmojis.push({ label: name, emoji: name, url, category });
  }
}

/** The image of a reaction that is a custom emoji: one of the known ones, or a path of this server. */
function reactionImage(key: string): string | undefined {
  return customEmojis.find((emoji) => emoji.url === key)?.url ?? (isLocalImagePath(key) ? key : undefined);
}

// ProseMirror plugin for the chat input: keeps its view for inserting emojis and feeds the emojipleter
function buildChatInputPlugin() {
  const { Plugin } = (foundry as any).prosemirror.state;
  return new Plugin({
    view: (view) => {
      chatInputView = view;
      return {
        update: (updated) => {
          if (emojiPleter instanceof AutocompleteEmojiPleter) emojiPleter.onViewUpdate(updated);
        },
        destroy: () => {
          if (chatInputView === view) chatInputView = undefined;
          emojiPleter?.close();
        },
      };
    },
  });
}

// The chat input (<prose-mirror id="chat-message">) asks for its ProseMirror plugins with a bubbling "plugins" event
function onConfigurePlugins(event) {
  if (!event.target?.closest?.("#chat-message")) return;
  event.plugins.chatReactions = buildChatInputPlugin();
}

// Catches the first editor activation, which happens before renderChatInput
document.addEventListener("plugins", onConfigurePlugins);
const watchedChatInputs = new WeakSet<HTMLElement>();

Hooks.on("renderChatInput", (_app, elements: Record<string, HTMLElement>) => {
  // The input moves between the sidebar, the notifications area and other windows, so also listen on the element itself
  const input = elements["#chat-message"];
  if (input && !watchedChatInputs.has(input)) {
    watchedChatInputs.add(input);
    input.addEventListener("plugins", onConfigurePlugins);
  }

  const controls = elements["#chat-controls"];
  if (controls) addEmojiButton(controls);
});

// The core major version (12, 13, 14…); the bundled v9 types do not know release.generation
function coreGeneration(): number {
  return (game.release as any).generation;
}

// v12 has no renderChatInput: the chat log renders its own textarea and controls
Hooks.on("renderChatLog", (_app, html) => {
  if (coreGeneration() >= 13) return;
  const controls = (html[0] ?? html).querySelector("#chat-controls") as HTMLElement | null;
  if (!controls || !game.settings.get("chatreactions", "add-emoji-button")) return;
  // As in v2.3.5, the button sits with the GM's export/clear buttons, which players do not have
  let buttons = controls.querySelector<HTMLElement>(".control-buttons");
  if (!buttons) {
    buttons = document.createElement("div");
    buttons.className = "control-buttons";
    controls.append(buttons);
  }
  // Core top-aligns the 24px roll mode select in the 28px row: the buttons line up with it (styles/module.css)
  buttons.classList.add("chat-reactions-controls");
  addEmojiButton(buttons);
});

// The emoji button next to the chat input, an icon like core's chat buttons; the Add Emoji Button setting turns it off
function addEmojiButton(container: HTMLElement) {
  if (!game.settings.get("chatreactions", "add-emoji-button")) return;
  if (container.querySelector(".chat-reactions-picker")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.classList.add("chat-reactions-picker", "ui-control", "icon", "fa-solid", "fa-face-smile");
  button.dataset.tooltip = utils.localize("picker.addEmoji"); // data-tooltip works from v12 on (data-tooltip-text only from v13)
  button.setAttribute("aria-label", utils.localize("picker.addEmoji"));
  button.addEventListener("click", () => openPicker(button));
  container.append(button);
}

/*
 * A popped-out message: its react button is one of the window's header buttons, drawn as core draws its own: in v12 an
 * a.header-button from the getChatPopoutHeaderButtons hook, in v13+ a button.header-control before Close, as v14 draws
 * its frame buttons. It moves with the window when v14 detaches it into a browser window of its own. Inside the message
 * the button lay under the header.
 */
// The bundled v9 types do not know this hook
(Hooks as any).on("getChatPopoutHeaderButtons", (app, buttons) => {
  if (coreGeneration() >= 13 || !game.settings.get("chatreactions", "compact-reaction-button")) return;
  buttons.unshift({
    label: "",
    class: "chat-reactions-react",
    icon: "fas fa-smile",
    tooltip: utils.localize("picker.addEmoji"),
    onclick: (event) => openPicker(event.currentTarget, app.message),
  });
});

Hooks.on("renderChatPopout", (app) => {
  // Foundry 14 fits a detached window to its application when it opens, not when the message renders anew (with a new
  // row of reactions, say): the window refits as core does it
  if (app.window?.windowId && app.window.windowId === app.id) {
    const win = (app.element?.ownerDocument?.defaultView ?? window) as Window;
    windowResized(win).then(() => (app as any)._refit?.());
  }

  if (!game.settings.get("chatreactions", "compact-reaction-button")) return;
  const frame: HTMLElement | undefined = app.element?.[0] ?? app.element;
  if (!frame) return;
  const close = frame.querySelector<HTMLElement>(".window-header :is([data-action=close], .header-button.close)");
  if (!close) return;
  const label = utils.localize("picker.addEmoji");
  let button = frame.querySelector<HTMLElement>(".window-header .chat-reactions-react");
  if (!button) {
    const created = document.createElement("button");
    created.type = "button";
    created.className = "header-control icon fa-solid fa-face-smile chat-reactions-react";
    created.dataset.tooltip = label;
    created.addEventListener("click", () => openPicker(created, app.message));
    // Left of the controls menu (⋮), which v12 does not have
    (close.parentElement!.querySelector("[data-action=toggleControls]") ?? close).before(created);
    button = created;
  }
  button.setAttribute("aria-label", label);

  // A system may lay the header over the message (dnd5e does, keeping the message's first row clear of one button):
  // the first row then keeps clear of all the header's buttons
  const header = close.parentElement!;
  const metadata = frame.querySelector(".message-metadata");
  if (!metadata || getComputedStyle(header).position !== "absolute") return;
  const buttons = [...header.querySelectorAll<HTMLElement>("a, button")].filter((b) => b.offsetWidth > 0);
  const left = Math.min(...buttons.map((b) => b.getBoundingClientRect().left));
  const clear = Math.ceil(metadata.getBoundingClientRect().right - left) + 4;
  frame.style.setProperty("--chat-reactions-header-buttons", `${clear}px`);
  frame.classList.add("chat-reactions-header-over");
});

// v13+ passes the message as an HTMLElement to renderChatMessageHTML; v12 only has renderChatMessage, with jQuery
Hooks.once("init", () => {
  if (coreGeneration() >= 13) Hooks.on("renderChatMessageHTML", renderMessage);
  else Hooks.on("renderChatMessage", (message, html) => renderMessage(message, html[0] ?? html));
});

// Logic for Button Styling and Rendering
function renderMessage(message, element: HTMLElement) {
  hideReactionCard(message.id); // its pill is being replaced

  const messagingElement =
    element.querySelector<HTMLElement>(".flavor-text") ?? element.querySelector<HTMLElement>(".message-content");
  if (!messagingElement) return;

  // Unicode emojis and known custom emoji codes in the text become images; the message's own markup stays as it is
  renderMessageEmojis(messagingElement, (name) => customEmojis.find((emoji) => emoji.emoji === name)?.url);

  // Reactions that are neither an emoji nor a known image are not shown: a message's author can write its flags
  const currentEmojiState = readReactions(message);
  let shown = 0;

  // Add All the reactions and render them accordingly as if the current user reacted or not
  const emojiRack = document.createElement("div");
  emojiRack.className = "chat-reactions-rack";
  // v12 draws its controls with other corners than v13+ (styles/module.css)
  if (coreGeneration() < 13) emojiRack.classList.add("chat-reactions-v12");
  for (const [key, value] of sortReactions(currentEmojiState, readReactedAt(message))) {
    const image = key.includes("/") ? reactionImage(key) : undefined;
    if (!image && !isUnicodeEmoji(key)) continue;
    shown++;
    let isvoted = false;
    const button = document.createElement("button");
    button.dataset.emoji = key;
    const voters = value as Array<string>;
    voters.forEach((voter) => {
      if (game.user?.id == voter) {
        isvoted = true;
      }
    });
    const ButtonContent = document.createElement("div");
    const EmojiReactions = document.createElement("p");
    EmojiReactions.textContent = formatCount(voters.length);
    if (image) {
      // Custom emoji
      const EmojiImage = document.createElement("img");
      EmojiImage.className = "emoji-image";
      EmojiImage.src = image;
      ButtonContent.appendChild(EmojiImage);
    } else {
      ButtonContent.appendChild(twemoji(document, key, "emoji-image"));
    }
    ButtonContent.className = "emoji-button-content";
    ButtonContent.appendChild(EmojiReactions);
    button.appendChild(ButtonContent);
    // Core v13+ styles disable pointer events on the children of buttons, so the button itself takes the hover and click.
    // Who reacted and when shows in the reaction card; screen readers get the names.
    button.setAttribute("aria-label", voters.map((userId) => game.users?.get(userId)?.name ?? "?").join(", "));
    if (isvoted) {
      button.className = "emoji-button emoji-active ";
    } else {
      button.className = "emoji-button reaction";
    }
    attachReactionCard(button, message, key, voters);
    button.addEventListener("click", function () {
      //@ts-ignore
      socketExecute(key, message);
    });
    emojiRack.appendChild(button);
  }

  // Compact Reaction Button on: a message adds reactions through a small button in its header, and has no +. Off: the +
  // follows the reactions on every message, alone where there are none, on a row of its own where the last row is full.
  if (game.settings.get("chatreactions", "compact-reaction-button")) {
    const compactButton = document.createElement("a");
    compactButton.className = "compact-reaction-button";
    compactButton.innerHTML = "<i class='fas fa-smile'></i>";
    // The same words as the emoji button of the chat input
    compactButton.dataset.tooltip = utils.localize("picker.addEmoji");
    compactButton.setAttribute("aria-label", utils.localize("picker.addEmoji"));
    // Right after the time: left of the message's own buttons (delete, the controls menu…), whatever core or the system
    // puts there
    const metadata = element.querySelector(".message-metadata");
    const time = metadata?.querySelector(":scope > .message-timestamp");
    if (time)
      time.after(" ", compactButton); // v12 lays the row out as text: spaces part its items
    else metadata?.prepend(compactButton);

    compactButton.addEventListener("click", () => openPicker(compactButton, message));
    if (shown) element.appendChild(emojiRack);
    return;
  }

  // The + after the reactions: a Font Awesome plus in the message's text color, visible on light and dark cards alike
  const p = document.createElement("button");
  p.type = "button";
  const plus = document.createElement("i");
  plus.className = "fa-solid fa-plus";
  p.append(plus);
  p.setAttribute("aria-label", utils.localize("addReaction"));
  p.className += "emoji-button trigger";
  p.addEventListener("click", () => openPicker(p, message));
  emojiRack.appendChild(p);
  element.appendChild(emojiRack);
}
