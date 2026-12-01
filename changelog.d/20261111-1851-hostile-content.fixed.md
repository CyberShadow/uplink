Hostile mail and messages can no longer make uplink fetch what they name

A mail's CSS could escape its sanitizing and load an image from its sender, a Matrix message's image could name a path to one of uplink's own URLs, and the image proxy took IPv6 addresses carrying private IPv4 ones for public. Each is closed, and checked against corpora of hostile mail and messages.

Commits: 367c1f6f3eb90ab2c979287a8159a5a0d6e60584 3e55ac15f14f11844effedf5e93403cd90144ee4 408eb3eef6f87631b5152cd1874ba0bbaeefe562
