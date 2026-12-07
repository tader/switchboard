Stable proof receipt observation

A terminal HTTP error does not establish whether the intended loopback listener
handled the staged proof earlier in the generation. Stable revoke replies may
now include proofRequestSeen. It is initialized false on challenge issue and set
true only where the existing authority, method, path, challenge and expiry checks
select the proof response. Revoke snapshots it before normal retirement clears
the proof. Commit, expiry and Stop cannot transfer it to another generation.
Instant revoke replies remain unchanged. No public endpoint or activation
condition changes; old clients ignore the optional field.

This is generation-level evidence. A true value means at least one exact request
selected proof, not that the terminal retry reached core or that proof bytes
arrived at the verifier. A false value does not exclude wrong-Host/path requests.
Missing or raced retirement replies are unknown to the desktop observer.

Validation: public ingress, sharing bridge and compatibility tests pass (14
tests), including real TLS loopback proxies that either return 404 before
forwarding or forward exact proof and replace the returned response with 404.
TypeScript typechecking passes.

The private synthetic bridge in test/fixtures/proof-attribution/bridge.ts lets
native tests drive the same controller. It never starts cloudflared or a public
tunnel. Native integration additionally checks both failure cases through normal
Start and the native proof checker, and successful proof/discovery to Online.
