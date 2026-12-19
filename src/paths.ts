// ホスト側の作業ファイル（所有者ロック、セッション状態、イベントログ）の置き場所
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, userInfo } from "node:os";

export const NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
// パスの一部に使うので、区切り文字や ".." を含む名前は受け付けない
export const SANDBOX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function stateDir(): string {
    const base = process.env.XDG_RUNTIME_DIR;
    const dir = base ? join(base, "sbx-claude-relay") : join(tmpdir(), `sbx-claude-relay-${userInfo().uid}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
}

export interface SessionPaths {
    owner: string; // このセッション名を使っている MCP サーバーの PID
    state: string; // 最後のセッション ID など（再開用）
    events: string; // watch 用のイベントログ（JSON Lines）
}

// 別々のリポジトリ（サンドボックス）で同じ名前を使っても衝突しないよう、サンドボックスごとに分ける
export function sessionPaths(sandbox: string, name: string): SessionPaths {
    if (!SANDBOX_PATTERN.test(sandbox)) throw new Error(`invalid sandbox name: ${sandbox} (allowed: ${SANDBOX_PATTERN})`);
    if (!NAME_PATTERN.test(name)) throw new Error(`invalid session name: ${name} (allowed: ${NAME_PATTERN})`);
    const dir = join(stateDir(), sandbox);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return {
        owner: join(dir, `${name}.owner`),
        state: join(dir, `${name}.state.json`),
        events: join(dir, `${name}.events.jsonl`),
    };
}

export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: any) {
        return e?.code === "EPERM";
    }
}

// サブエージェント由来の文字列から制御文字（エスケープシーケンスなど）を取り除く。改行とタブは残す
export function sanitize(s: string): string {
    return s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
