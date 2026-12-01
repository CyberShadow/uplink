An upgrade interrupted while migrating the database no longer breaks it

A server stopped during a migration could leave it applied but unrecorded, and then fail at every start.

Commits: adb82ac07b38115b0522bf3f3be4ed51395959bf
