# fleet-uptime

Checks from outside whether a set of websites are up, every 15 minutes, and sends a phone alert through
[ntfy](https://ntfy.sh) when one goes down.

- A target must fail twice, 90 seconds apart, before it counts.
- One alert per incident, and one when it clears.
- A redirect counts as down unless it's expected.
- The public repo is the point: Actions minutes are free. Targets and the alert topic are repo secrets. Logs hold only counts and keyed ids.
