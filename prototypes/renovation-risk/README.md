# Move-in forecast prototype

Run `python3 -m http.server 8080 --bind 127.0.0.1 --directory prototypes/renovation-risk` from the checkout and open [the preview](http://127.0.0.1:8080). Run `node --test tests/renovation-risk.test.mjs` to verify the example against Turnkey’s scheduler.

This standalone interaction uses synthetic May 2027 reports. It makes no project writes, changes no appointments and adds no viewer controls or MCP tools to the released package.

Try the two May 9 reports. Both use nine elapsed days. Only the reported working days enter the pooled production rate. Select Bath tile for the evidence. Switch to May 4 and tighten the vanity ETA to see risk change even when the median holds. Set the deadline to May 16 to explore the effect of an earlier inspection.

The model enumerates weighted paths through a fixed example schedule. A shared crew speed links unfinished tile jobs. Shipping, fit-out time and later inspection availability vary independently. Move-in follows inspection by one calendar day. Bars run from the median start to the median finish. These dates can come from different scenarios. The duration label gives the 10th to 90th percentile of elapsed time, including waits. Diamonds mark median dates for one-day events. Dots mark other possible days and fade with distance from the median span. Exact finish probabilities appear in the selected row’s detail. Select a task to see its probability of finishing on each date. Select it again to collapse the detail. The deadline figure includes all outcomes up to and including the selected date. The reference forecast always uses the original May 1 plan.

Only the central pace learns from the example observations. The spread and availability weights are illustrative assumptions. The model assumes May 26 remains available and omits later disruptions. These estimates should not be used to make real commitments.
