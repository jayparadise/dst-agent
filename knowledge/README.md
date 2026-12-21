# Knowledge folder

Every `.md` file in this folder is searchable by the Slack agent (`search_knowledge`). Put the trading team's training documents here as Markdown, one file per document: the traders' manuals, sport setup guides, the bet verification manual, custom market setup and so on.

The agent quotes from these files when a trader asks how something is done, and reads them before a task it has not been given a tool for. It can only act through its tools; a document on its own does not let it change anything in the trading tool.

`HANDOVER.md` in the repo root is searched as well.
