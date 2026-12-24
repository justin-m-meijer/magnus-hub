# Changelog

## 0.2.0 (24 Dec 2026)

* **Automatic cart** (Magnus 1.3, Pro): saved searches with "Add New Releases to Cart" on are looked up by the hub
  every 30 minutes (`MAGNUS_AUTOCART_MINUTES`), also while Magnus is closed or the phone is off. What fits waits on
  the hub until Magnus takes it into its cart. With a subscription the phone gets "Added to Your Cart" through the
  push relay. The same rules as the app: the search's own filters, never passworded, one release per film or episode
  (the best), never one already seen, in the cart, queue or history, at most 5 per search per day, none past 40 in
  the cart.
* Indexers that fail are asked less often (up to every 6 hours); one that reports its API limit (nearly) used waits
  until the next day.

## 0.1.0

* First release: SABnzbd and NZBGet in one place, Live Activities, notifications and saved-search alerts.
