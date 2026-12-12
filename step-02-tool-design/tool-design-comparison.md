# Tool design comparison

The real server exposes `list_notes`, `get_note`, `create_note`, and `delete_note`. Each name says what the tool does, each description explains when it applies, and each schema limits the arguments. Read tools and changes have separate annotations, so a client can make a better permission decision.

The deliberately weak `manage` example has no description and accepts two optional strings. The model cannot tell what actions are supported, which value is required, or whether a call reads or changes data. A clear, separate tool for each action gives the model and host the information needed to choose and handle calls correctly.

`src/bad-tool-design.example.ts` is not imported by the Worker and is never registered in the live server.
