Decision: may the core update to whatsapp-rust 0.9.0 be merged as it is, or must ML-KEM first be kept out of the two session functions to save 33 to 45 MB per process?
Run: `./run.sh [new output folder]`, then send back `result.txt` and `trace.jsonl`; 903 and 904 always run, 897 and 910 only if those two confirm the V8 explanation.
Time (estimate): 15 to 25 minutes for the two builds, 903 and 904; 20 to 30 minutes more if 897 and 910 are needed.
Cores: all of them during the builds, 1 to 2 while measuring. Memory: about 2 GB free.
Alone: yes, no other heavy job beside it, and the Mac should not be swapping. A slow clock doesn't matter, because it measures memory and not time.
