// Follows the active installation on the chat's own Portal subscription. Rendering is optional.
import {
  type AgentEvent,
  type AgentSession,
  currentSceneInstallation,
  type ResolvedSceneBundle,
  resolveSceneBundle,
  type SetSceneEvent,
} from "@portal-protocol/core/v1";
import { cliErrorMessage } from "./rpcClient";
import { canOpenWindow, type SceneRendererMode } from "./sceneRendererMode";
import { rendererUrl } from "./sceneRuntime";

export type { SceneRendererMode } from "./sceneRendererMode";
export interface SceneNotice {
  since?: number;
  activity: string;
  queued: number;
  approval: string;
  approvalId?: string;
}
export interface SceneCommandResult {
  draft?: string;
  message?: string;
}
export interface SceneCommands {
  choices(prefix: string): { value: string; detail: string }[];
  run(text: string, approvalId: string | null): Promise<SceneCommandResult>;
}
export interface OfferedScene {
  subscribeNotice(listener: (notice: SceneNotice) => void): () => void;
  session: AgentSession;
  sequence: number;
  scene: SetSceneEvent;
  bundle?: ResolvedSceneBundle;
  token?: string;
  submitPrompt(text: string): Promise<boolean>;
  commands: SceneCommands;
}
export interface SceneRenderer {
  show(signal: AbortSignal, hide: () => void, quit: () => void): Promise<void>;
  /** Brings a scene window to the front, when the scene is in one. */
  raise?(): void;
  close(): Promise<void>;
}

/** True for the renderer's report that the terminal has no Kitty graphics. */
function kittyUnsupported(error: Error): boolean {
  return "code" in error && error.code === "kitty-unsupported";
}
type Suspend = (run: () => Promise<void>) => Promise<void>;

/** Metadata that is safe to put on a terminal command line or banner. */
function label(text: string): string {
  return text.replace(/\p{C}/gu, " ");
}

/** One chat view and at most one approved scene share a terminal and a session. */
export class ChatScenes {
  private session?: AgentSession;
  private unsubscribe?: () => void;
  private sceneId?: string;
  private offer?: OfferedScene;
  private approved = false;
  private declined = false;
  private rejectionId?: string;
  private renderer?: SceneRenderer;
  private stop?: AbortController;
  private active?: Promise<void>;
  private reopen = false;
  private cleanup: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private note = "";
  private approvalPending = false;
  private notice: SceneNotice = { activity: "", queued: 0, approval: "" };
  private noticeListeners = new Set<(notice: SceneNotice) => void>();
  private recentTool?: string;
  onReturnToTool?: (id: string) => void;
  commands?: SceneCommands;
  private afterReturn?: () => void;

  /** Finish a command that needs the transcript once Ink owns the terminal again. */
  showChat(action: () => void) {
    // A scene in a window leaves the chat on screen.
    if (!this.active || this.windowed) return action();
    this.afterReturn = action;
    this.stop?.abort();
  }

  /** Only the trusted scene host subscribes to footer notices. */
  private subscribeNotice = (listener: (notice: SceneNotice) => void) => {
    this.noticeListeners.add(listener);
    listener(this.notice);
    return () => {
      this.noticeListeners.delete(listener);
    };
  };

  /** Avoid sending a browser update on every streamed text token. */
  activity(text: string, queued: number, id?: string, since?: number) {
    this.recentTool = id;
    if (
      text === this.notice.activity &&
      queued === this.notice.queued &&
      since === this.notice.since
    )
      return;
    this.notice = { ...this.notice, activity: text, queued, since };
    for (const listener of this.noticeListeners) listener(this.notice);
  }

  /** Commands currently relevant to the installation and its consent decision. */
  choices() {
    if (!this.offer || (this.approvalPending && !this.approved)) return [];
    const title = label(this.offer.scene.title ?? "Untitled scene");
    const choices = [
      {
        value: "/scene",
        detail: (this.approved ? "Return to " : "Open ") + title,
      },
    ];
    if (!this.approved && !this.declined)
      choices.push({ value: "/decline", detail: `Dismiss ${title}` });
    return choices;
  }
  suspend?: Suspend;
  quit?: () => void;
  /** Loads the browser backend, only when a scene first opens. */
  loadRenderer = async (
    offer: OfferedScene,
    mode: SceneRendererMode,
  ): Promise<SceneRenderer> => {
    const module: {
      createRenderer(
        offer: OfferedScene,
        mode: SceneRendererMode,
      ): SceneRenderer;
    } = await import(rendererUrl.href);
    return module.createRenderer(offer, mode);
  };
  /** True when the scene shows in a desktop window: chosen, or the
   * terminal turned out to have no Kitty graphics. */
  private windowed: boolean;
  /** `kittyGraphics` is the terminal's answer to the startup probe
   * (`probeKittyGraphics`): false makes `auto` open scenes in a window;
   * undefined (not asked, or no answer) leaves it to the first open. */
  constructor(
    private readonly submitPrompt: OfferedScene["submitPrompt"],
    private mode: SceneRendererMode = "auto",
    private readonly restriction?: string,
    kittyGraphics?: boolean,
  ) {
    this.windowed =
      mode === "window" ||
      (mode === "auto" && kittyGraphics === false && canOpenWindow());
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.note;
  private notify(text: string) {
    this.note = text;
    for (const listener of this.listeners) listener();
  }
  private hint() {
    const offer = this.offer;
    if (!offer) return "";
    const title = label(offer.scene.title ?? "Untitled scene");
    const state = this.approved
      ? "Scene"
      : this.declined
        ? "Scene declined"
        : "Scene pending";
    const action =
      this.approvalPending && !this.approved
        ? "Resolve the pending approval to open"
        : this.approved
          ? this.windowed
            ? "In a window · Ctrl+] to bring it forward"
            : "Ctrl+] to return to scene"
          : this.windowed
            ? "Ctrl+] to open in a window"
            : "Ctrl+] to open";
    const heading = `${state} · ${title} · ${action}`;
    if (this.approved) return heading;

    const files = offer.bundle
      ? ` · ${Object.keys(offer.scene.files ?? {}).length} bundle files, ${offer.bundle.totalBytes} bytes`
      : "";
    const access = offer.scene.fileAccess?.length
      ? ` · reads ${offer.scene.fileAccess.map(label).join(", ")}`
      : "";
    const network = offer.scene.csp ? " · external network disabled" : "";
    const decline = this.declined ? "" : " · /decline to dismiss";
    return `${heading}${decline}\nReads session events and can send commands${files}${access}${network}`;
  }

  /** The controller calls this on URL changes as well as initial attach. */
  attach(session: AgentSession | undefined, token?: string) {
    if (session === this.session) return;
    this.unsubscribe?.();
    this.reset();
    this.session = session;
    if (!session) return;
    const receive = (event: AgentEvent) => {
      const p = event.payload;
      if (p.type === "setScene" && event.sequence !== undefined) {
        this.reset();
        this.sceneId = p.sceneId;
        if (this.restriction) {
          this.notify(`Scene unavailable · ${label(this.restriction)}`);
          return;
        }
        const bundle = p.files
          ? resolveSceneBundle(p.files, session.log, event.sequence)
          : undefined;
        if (p.files && !bundle) {
          this.notify("Scene bundle unavailable · chat is ready");
          void session
            .rejectScene(p.sceneId, { reason: "bundle-unsupported" })
            .catch(() => {});
          return;
        }
        this.offer = {
          session,
          scene: p,
          sequence: event.sequence,
          bundle,
          token,
          submitPrompt: this.submitPrompt,
          commands: {
            choices: (prefix) => this.commands?.choices(prefix) ?? [],
            run: async (text, id) =>
              this.commands?.run(text, id) ?? {
                message: "Chat is unavailable.",
              },
          },
          subscribeNotice: this.subscribeNotice,
        };
        this.notify(this.hint());
      } else if (p.type === "removeScene" && this.sceneId === p.sceneId)
        this.reset();
      else if (
        p.type === "setSceneView" &&
        this.offer?.scene.sceneId === p.sceneId
      ) {
        if (p.view === "chat") {
          this.reopen = false;
          this.stop?.abort();
        } else if (this.approved && !this.approvalPending) this.open();
      }
    };
    // On a seeded session only the current installation is actionable.
    const installed = currentSceneInstallation(session.log);
    if (installed) {
      const from = session.log.findIndex(
        ({ sequence }) => sequence === installed.sequence,
      );
      for (const event of session.log.slice(from)) receive(event);
    }
    this.unsubscribe = session.onEvent(receive);
    void session.connect().catch(() => {});
  }

  /** Publish the pending decision to the trusted host footer. */
  approvals(
    pending: boolean,
    description = "Approval needed",
    approvalId?: string,
  ) {
    const approval = pending ? description : "";
    if (
      this.notice.approval !== approval ||
      this.notice.approvalId !== approvalId
    ) {
      this.notice = { ...this.notice, approval, approvalId };
      for (const listener of this.noticeListeners) listener(this.notice);
    }
    if (this.approvalPending === pending) return;
    this.approvalPending = pending;
    if (this.offer) this.notify(this.hint());
  }

  /** Handles local chat commands before the prompt reaches the agent. */
  command(text: string): boolean {
    if (text !== "/scene" && text !== "/decline") return false;
    const offer = this.offer;
    if (!offer) {
      if (!this.note) this.notify("No scene is available in this session.");
      return true;
    }
    if (text === "/scene" && this.approvalPending && !this.approved) {
      this.notify(this.hint());
      return true;
    }
    if (text === "/scene") {
      this.approved = true;
      this.declined = false;
      this.notify(this.hint());
      this.open();
    } else if (!this.approved) {
      this.declined = true;
      this.notify(this.hint());
      this.rejectionId ??= offer.session.newCommandId();
      void offer.session
        .rejectScene(offer.scene.sceneId, { commandId: this.rejectionId })
        .catch(() => {
          if (this.offer === offer)
            this.notify("Could not deliver decline · /decline to retry");
        });
    }
    return true;
  }

  private open() {
    const offer = this.offer,
      suspend = this.suspend;
    if (!offer || !suspend || (this.approvalPending && !this.approved)) return;
    if (this.active) {
      if (this.windowed) this.renderer?.raise?.();
      else this.reopen = !!this.stop?.signal.aborted;
      return;
    }
    const stop = new AbortController();
    this.stop = stop;
    let quitting = false;
    // A window leaves the terminal to the chat; a terminal scene takes it.
    const run = async () => {
      if (!this.renderer) {
        const renderer = await this.loadRenderer(
          offer,
          this.windowed ? "window" : this.mode,
        );
        if (stop.signal.aborted) {
          await renderer.close();
          return;
        }
        this.renderer = renderer;
      }
      await this.renderer.show(
        stop.signal,
        () => stop.abort(),
        () => {
          quitting = true;
          stop.abort();
        },
      );
    };
    this.active = (this.windowed ? run() : suspend(run))
      .catch(async (error) => {
        if (this.offer !== offer) return;
        const failed = this.renderer;
        this.renderer = undefined;
        await failed?.close().catch(() => {});
        if (this.offer !== offer) return;
        if (
          !this.windowed &&
          this.mode === "auto" &&
          error instanceof Error &&
          kittyUnsupported(error) &&
          canOpenWindow()
        ) {
          this.windowed = true;
          this.reopen = true;
          this.notify(this.hint());
          return;
        }
        this.notify(
          `Scene unavailable: ${label(cliErrorMessage(error).split("\n")[0] ?? "renderer failed")} · Ctrl+] to retry`,
        );
      })
      .finally(() => {
        this.active = undefined;
        this.stop = undefined;
        const afterReturn = this.afterReturn;
        this.afterReturn = undefined;
        if (quitting) this.quit?.();
        else if (afterReturn && this.offer === offer) afterReturn();
        else if (this.reopen && this.approved) {
          this.reopen = false;
          this.open();
        } else if (
          this.offer === offer &&
          !this.approvalPending &&
          this.recentTool
        )
          this.onReturnToTool?.(this.recentTool);
      });
  }

  private reset() {
    this.sceneId = undefined;
    this.reopen = false;
    this.stop?.abort();
    const renderer = this.renderer,
      active = this.active;
    this.renderer = undefined;
    if (renderer)
      this.cleanup = Promise.allSettled([this.cleanup, active])
        .then(() => renderer.close())
        .catch(() => {});
    this.offer = undefined;
    this.approved = false;
    this.declined = false;
    this.rejectionId = undefined;
    this.notify("");
  }
  async close() {
    this.unsubscribe?.();
    this.reset();
    await this.active;
    await this.cleanup;
  }
}
