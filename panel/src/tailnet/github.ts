import type { GithubReader } from "../actions/tailnet";

const SHA = /^[0-9a-f]{7,40}$/;
const REF = /^(main|[0-9a-f]{7,40})$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export class GithubCompare implements GithubReader {
  constructor(private repo: string, private base = "https://api.github.com", private timeoutMs = 5000, private fetcher: typeof fetch = fetch) {
    if (!REPO.test(repo)) throw new Error("invalid repository");
  }

  async contains(ancestor: string, descendant: string): Promise<boolean | null> {
    if (!SHA.test(ancestor) || !REF.test(descendant)) return null;
    try {
      const res = await this.fetcher(`${this.base.replace(/\/+$/, "")}/repos/${this.repo}/compare/${descendant}...${ancestor}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "vespiridion-panel" },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "manual",
      });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const body = (await res.json()) as { status?: string };
      if (body.status === "behind" || body.status === "identical") return true;
      if (body.status === "ahead" || body.status === "diverged") return false;
      return null;
    } catch {
      return null;
    }
  }
}
