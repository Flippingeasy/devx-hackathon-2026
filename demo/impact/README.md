# Sample data for `campaign-impact`

Made up, not read from any chain: a 30-day campaign on a pool that held
1,000,000 before it. Some wallets come for the rewards and leave the day they
stop, some come and stay, one adds and one withdraws. The comparison asset
grows 5% over the same days.

    just -f off-chain/Justfile campaign-impact "$PWD/demo/impact/snapshots-campaign.json" \
      --start 2027-01-15 --end 2027-02-14 --bounties 422000000 \
      --compare "$PWD/demo/impact/snapshots-comparison.json" --after 7 --after 30
