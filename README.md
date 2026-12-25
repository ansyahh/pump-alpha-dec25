# Pump Alpha Dec25

A deterministic momentum paper-trading bot built for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 24 Alpha)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b).

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/ansyahh/pump-alpha-dec25/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/ansyahh/pump-alpha-dec25/reward.svg)

The bot reads each batch of pump.fun curve events from the replay harness,
buys coins whose recent flow is dominated by buys and whose price climbed
steadily (not vertically), sizes every buy under the 1%-of-real-reserve cap,
and exits on take-profit, stop-loss, a trailing give-back, a quiet tape, or
a time stop. Paper money only; no real funds are traded.

More about the platform: https://make.fun
