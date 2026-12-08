// Mints each ASG grant's token from the owner's sign-ins on this machine, for the egress proxy to
// add outside the microVM: az for Azure resources, or the MSAL cache an app's own client keeps,
// read and never written. Azure tokens last about an hour, so a link renews them while it runs.

import { AzureCliCredential } from "@azure/identity";
import { PublicClientApplication } from "@azure/msal-node";
import type { AsgGrant, AsgNode, TokenSource } from "../../model";
import { grantSecretKey } from "./sandboxEgress";

/** How often a link renews its grants' tokens, well inside their hour. */
export const GRANT_TOKEN_RENEWAL_MS = 30 * 60_000;

/** Each grant's token by its secret key; GitHub grants share the node's own token. */
export async function grantTokens(node: Pick<AsgNode, "grants">): Promise<Record<string, string>> {
  const minted = await Promise.all(
    node.grants.flatMap((grant) => {
      const source = tokenSource(grant);
      return source.from === "gh"
        ? []
        : [mint(source).then((token) => [grantSecretKey(grant), token] as const)];
    }),
  );
  return Object.fromEntries(minted);
}

function tokenSource(grant: AsgGrant): TokenSource {
  switch (grant.kind) {
    case "githubRead":
      return { from: "gh" };
    case "kusto":
      return { from: "az", scope: `https://${grant.cluster}/.default` };
    case "mcp":
      return grant.token;
  }
}

async function mint(source: Exclude<TokenSource, { from: "gh" }>): Promise<string> {
  if (source.from === "az") return (await new AzureCliCredential().getToken(source.scope)).token;
  const app = new PublicClientApplication({
    auth: {
      clientId: source.clientId,
      authority: `https://login.microsoftonline.com/${source.tenantId}`,
    },
    cache: {
      cachePlugin: {
        beforeCacheAccess: async (context) =>
          context.tokenCache.deserialize(await Bun.file(source.cacheFile).text()),
        afterCacheAccess: async () => {},
      },
    },
  });
  const [account] = await app.getTokenCache().getAllAccounts();
  if (!account) {
    throw new Error(
      `No one is signed in to ${source.cacheFile}. Sign in once with that app's own client.`,
    );
  }
  return (await app.acquireTokenSilent({ account, scopes: [source.scope] })).accessToken;
}
