// `aex completion <shell>` generator for zsh, bash, and fish.

import { CONFIG_KEYS } from "./config";

export type CompletionShell = "zsh" | "bash" | "fish";

const TOP_COMMANDS = [
  "run",
  "chat",
  "init",
  "pack",
  "check",
  "inspect",
  "publish",
  "sessions",
  "scenes",
  "skills",
  "setup",
  "pic",
  "providers",
  "credentials",
  "config",
  "doctor",
  "login",
  "logout",
  "whoami",
  "clear",
  "docs",
  "sdk",
  "upgrade",
  "completion",
] as const;

const CHAT_FLAGS = ["--uuid", "--scene-renderer", "--token-env"] as const;

const RUN_FLAGS = [
  "--token-env",
  "--serve",
  "--tui",
  "--chat",
  "--web",
  "--resume",
  "--new-session",
  "--workspace",
  "--mount",
  "--pic",
  "--model",
  "--model-alias",
  "--grants",
  "--mcp",
  "--connector",
  "--internet",
  "--configure",
  "--yes",
  "--allow-manifest-mcps",
  "--image",
  "--pull",
  "--port",
  "--platform",
  "--api-url",
  "--api-token",
  "--no-cache",
  "--from-export",
  "--scene-renderer",
  "--verbose",
] as const;

/** Parses and validates a shell name for `aex completion`. */
export function parseCompletionShell(raw: string): CompletionShell {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "zsh" || normalized === "bash" || normalized === "fish") {
    return normalized;
  }
  throw new Error(
    `unsupported shell ${JSON.stringify(raw)}; expected zsh, bash, or fish`,
  );
}

/** Returns a completion script for `shell`. */
export function generateCompletionScript(shell: CompletionShell): string {
  const cmds = TOP_COMMANDS.join(" ");
  const keys = CONFIG_KEYS.join(" ");
  const runFlags = RUN_FLAGS.join(" ");
  const chatFlags = CHAT_FLAGS.join(" ");

  if (shell === "zsh") {
    return `#compdef aex
# Add to your ~/.zshrc:
#   eval "$(aex completion zsh)"

_aex() {
  local -a commands
  commands=(
    'run:Run an agent locally or chat with a Portal URL'
    'chat:Open an interactive Portal chat for a running agent'
    'init:Scaffold a new agent directory'
    'pack:Package an agent directory into an .axe bundle'
    'check:Check a bundle integrity against its lockfile'
    'inspect:Print lockfile contents from a bundle'
    'publish:Pack, check, and publish an agent bundle'
    'sessions:List, remove, or prune saved local sessions'
    'scenes:Set up the browser for interactive scenes'
    'skills:Set up the build-agent skill for coding agents'
    'setup:Set up local providers and credentials'
    'pic:Manage PIC profiles'
    'providers:Manage provider accounts'
    'credentials:Manage local credentials'
    'config:Inspect or change CLI configuration'
    'doctor:Check local auth, runtime, microsandbox, and scene setup'
    'login:Sign in to the platform in the browser'
    'logout:Revoke stored platform session and delete credentials'
    'whoami:Print the signed-in account'
    'clear:Archive local development chats on the platform'
    'docs:Serve the docs site locally'
    'sdk:Manage vendored SDK packages'
    'upgrade:Upgrade the installed aex kit'
    'completion:Generate shell completion scripts'
  )

  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi

  case "$words[2]" in
    pic) if (( CURRENT == 3 )); then compadd list add edit use; fi ;;
    providers) if (( CURRENT == 3 )); then compadd list add configure use register remove; fi ;;
    credentials) if (( CURRENT == 3 )); then compadd list configure logout remove; fi ;;
    config)
      if (( CURRENT == 3 )); then
        compadd get set unset
      elif (( CURRENT == 4 )); then
        compadd ${keys}
      fi
      ;;
    scenes|skills)
      if (( CURRENT == 3 )); then
        compadd install
      fi
      ;;
    sessions)
      if (( CURRENT == 3 )); then
        compadd ls rm prune
      fi
      ;;
    completion)
      if (( CURRENT == 3 )); then
        compadd zsh bash fish
      fi
      ;;
    chat)
      if [[ "$words[CURRENT]" == -* ]]; then compadd ${chatFlags}; fi
      ;;
    run)
      if [[ "$words[CURRENT]" == -* ]]; then
        compadd ${runFlags}
      else
        _files
      fi
      ;;
    *)
      _files
      ;;
  esac
}

compdef _aex aex
`;
  }

  if (shell === "bash") {
    return `# Add to your ~/.bashrc:
#   eval "$(aex completion bash)"

_aex_completions() {
  local cur prev cmd
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${cmds}" -- "\${cur}") )
    return
  fi

  case "\${cmd}" in
    pic) if [[ \${COMP_CWORD} -eq 2 ]]; then COMPREPLY=( $(compgen -W "list add edit use" -- "\${cur}") ); fi ;;
    providers) if [[ \${COMP_CWORD} -eq 2 ]]; then COMPREPLY=( $(compgen -W "list add configure use register remove" -- "\${cur}") ); fi ;;
    credentials) if [[ \${COMP_CWORD} -eq 2 ]]; then COMPREPLY=( $(compgen -W "list configure logout remove" -- "\${cur}") ); fi ;;
    config)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "get set unset" -- "\${cur}") )
      elif [[ \${COMP_CWORD} -eq 3 ]]; then
        COMPREPLY=( $(compgen -W "${keys}" -- "\${cur}") )
      fi
      ;;
    scenes|skills)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "install" -- "\${cur}") )
      fi
      ;;
    sessions)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "ls rm prune" -- "\${cur}") )
      fi
      ;;
    completion)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "zsh bash fish" -- "\${cur}") )
      fi
      ;;
    chat)
      COMPREPLY=( $(compgen -W "${chatFlags}" -- "\${cur}") )
      ;;
    run)
      if [[ "\${cur}" == -* ]]; then
        COMPREPLY=( $(compgen -W "${runFlags}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -f -- "\${cur}") )
      fi
      ;;
    *)
      COMPREPLY=( $(compgen -f -- "\${cur}") )
      ;;
  esac
}

complete -F _aex_completions aex
`;
  }

  // fish
  return `# Save to ~/.config/fish/completions/aex.fish:
#   aex completion fish > ~/.config/fish/completions/aex.fish

complete -c aex -f -n "__fish_use_subcommand" -a "${cmds}"
complete -c aex -f -n "__fish_seen_subcommand_from pic" -a "list add edit use"
complete -c aex -f -n "__fish_seen_subcommand_from providers" -a "list add configure use register remove"
complete -c aex -f -n "__fish_seen_subcommand_from credentials" -a "list configure logout remove"
complete -c aex -f -n "__fish_seen_subcommand_from config" -a "get set unset"
complete -c aex -f -n "__fish_seen_subcommand_from config; and __fish_seen_subcommand_from get set unset" -a "${keys}"
complete -c aex -f -n "__fish_seen_subcommand_from scenes" -a "install"
complete -c aex -f -n "__fish_seen_subcommand_from skills" -a "install"
complete -c aex -f -n "__fish_seen_subcommand_from sessions" -a "ls rm prune"
complete -c aex -f -n "__fish_seen_subcommand_from completion" -a "zsh bash fish"
${CHAT_FLAGS.map(
  (flag) =>
    `complete -c aex -n "__fish_seen_subcommand_from chat" -l ${flag.slice(2)}`,
).join("\n")}
${RUN_FLAGS.map((flag) => `complete -c aex -n "__fish_seen_subcommand_from run" -l ${flag.slice(2)}`).join("\n")}
`;
}
