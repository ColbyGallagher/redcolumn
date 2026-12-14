# Chat with an AI assistant

You can chat with an AI about the open drawings in redcolumn. It can read them, measure, mark them up and total quantities, with the same tools an AI client gets from the [MCP server](#mcp). The chat works with **Claude**, **ChatGPT**, and any server that speaks OpenAI's chat API, such as OpenRouter (for Hermes and many other models), Ollama or LM Studio.

Click the red **Chat** button at the right end of the status bar, or use {{Window > Chat}}. The chat opens on the right side of the window. Click the button again to hide it. Drag the chat's left edge to make it wider or narrower. redcolumn remembers whether it was open and how wide it was.

## Sign in

Choose the AI under **Service**, fill in its form and click **Connect**. redcolumn checks the key with the service before it keeps it.

### Claude

1. Make an API key in the Anthropic Console (console.anthropic.com, under API keys).
2. Paste it under **Anthropic API key** and click **Connect**.

Leave **API address (optional)** empty to use Anthropic. Type another address only if your company reaches Claude through its own gateway.

### ChatGPT

1. Make an API key on the OpenAI platform (platform.openai.com, under API keys). A ChatGPT subscription is separate from the API: the key needs API credit.
2. Paste it under **OpenAI API key** and click **Connect**.

### OpenAI-compatible server (Hermes, Ollama, LM Studio)

1. Type the server's address under **Server address**, ending in `/v1`:
   - OpenRouter (Hermes and many other models): `https://openrouter.ai/api/v1`
   - Ollama on this computer: `http://localhost:11434/v1`
   - LM Studio on this computer: `http://localhost:1234/v1`
2. Type the **Model**, such as `nousresearch/hermes-4-70b` on OpenRouter or `llama3.1` in Ollama. If the server lists its models, you can also pick one later.
3. Paste an **API key (optional)** if the server needs one (OpenRouter does; a local Ollama doesn't), and click **Connect**.

Plain `http` addresses work only for a server on this computer. Anything else needs `https`.

### Where the key is kept

The desktop app saves the key encrypted in your user account and sends it only to the address you signed in with. The page never sees it again after you click **Connect**. If this computer has no system key store, the key is kept only until you quit the app.

In the web version the key is kept only in the tab's memory: it is never saved, and it is gone when you close or reload the tab. The web version can reach Claude, ChatGPT, OpenRouter, and Ollama or LM Studio on their usual ports. Another server needs the desktop app, or a web build set up for it.

The **Sign Out** button at the top of the chat forgets the key.

## Pick a model

The **Model** menu lists the models the service offers you. Claude offers **Claude Opus 5.5**, **Claude Sonnet 5** (the default) and **Claude Haiku 4.5**, then any other models your account has. ChatGPT lists the OpenAI chat models your key can use. An OpenAI-compatible server lists its own models, and always the one you typed. redcolumn remembers your choice for each service.

## Ask

Type a message and press Enter. Shift+Enter starts a new line. While the AI works, the chat shows **Thinking**, or what it is doing at that moment, such as "List the markups on page 3". **Stop** ends it.

- **Mention things with @.** Type `@` to choose an open document, a sheet, a picture or file attachment in a document, or an open 3D model. The name shows as a colored chip, and the AI is told exactly which one you mean. Backspace deletes a chip all at once.
- **The AI knows where you are.** Each message tells it which document and page you are looking at.
- **Links in answers.** When the AI writes "page 12", "pages 3–5", "sheet A-201" or "markup #7", the words become links. Click one to go there. Page numbers follow the document's own page labels. A markup link also selects the markup.

## Changes show live, and Undo is one click

Changes the AI makes to markups (adding, editing or deleting them) happen right away. You don't need to allow them first. Each new or changed markup glows for a moment on the page. Click the target button at the top of the chat (**Follow Edits**) to choose whether the view moves to each change.

Under every answer that changed something, the chat says what changed. **Undo Changes** takes back only that answer's changes. Markups you added or changed yourself afterwards stay as they are:

- If you changed a markup after the AI did, your change is kept. The AI's other changes to that markup are still undone. The chat says how many markups kept your edits.
- If you deleted a markup the AI had added, there is nothing to undo for it.
- **Redo** puts the answer's changes back. {{Edit > Undo}} can also take back an Undo Changes.

The AI is told about your undo with your next message, so it does not build on changes that are gone.

Some actions can't be undone in the app: saving, closing or exporting files, changing a document's pages, and anything that leaves redcolumn. For these, the chat asks first. **Allow** and **Deny** buttons appear in the chat, not in a pop-up window. **Deny** tells the AI you said no. To be asked before every change, turn on **Chat: ask before the assistant changes markups** in Settings.

## Show me

The AI can point at things on the drawing:

- **Go to** a page, a sheet, a markup or part of a page. The view scrolls and zooms there.
- **Highlight** markups or areas with a glowing outline, sometimes with a short caption. It fades after a few seconds and is not saved in the document.
- **See your screen.** When you ask "what am I looking at?", the AI can take a picture of the drawing as it shows on your screen. It also gets the page, the markups in view and the words in view. Claude and ChatGPT get the picture itself. An OpenAI-compatible server gets the text only, since many of its models take no pictures.

## Live equations

The AI can write calculations as small live cells, like spreadsheet cells. Each cell shows its result, and the result updates when the markups change:

- `=12.5 * 40` works out a number.
- `total = area(subject:"5/8 GWB") * 1.1` gives the cell a name. Later cells can use the name, such as `=total * 0.08`.
- Quantity functions add up the takeoff, as Quantity Link does: **area**, **length**, **perimeter**, **wallArea**, **volume**, **count**, **markups** (how many markups match) and **cost**. Filter what they add up with `subject:`, `label:`, `layer:`, `color:`, `author:`, `status:`, `space:` and `page:"1-3"`. A list in brackets matches any of its values.
- **sum**, **min**, **max**, **round**, **ceil**, **floor**, **abs** and **sqrt** work too, as do `+ - * / ^` and `%`.

Click a cell to edit it. Press Enter to keep your change, or Esc to cancel it. Cells that use it update. You can also type a line that starts with `=` in your own message. A cell that uses itself, a name that doesn't exist, or quantities in different units shows an error, such as `#cycle`. Point at the error to see what is wrong. With each message, the AI gets the current values of the named cells.

## Checkpoints

redcolumn saves [checkpoints](#checkpoints) of your markups as you and the AI work. The **Checkpoints** tab at the top of the chat lists them.

## How the tools work

Claude, ChatGPT and most OpenAI-compatible servers take redcolumn's tools directly: the AI asks for a tool, redcolumn checks the request against the tool's description, runs it and sends back the result. A request that doesn't match the tool is not run; the AI is told what was wrong.

Some servers and models take no tools. When a server refuses them, redcolumn switches to describing its tools in your message and asking the AI to request one in a set format, as it does for Glean. This depends on the model following the instructions.

After 12 rounds of tools for one message, the chat stops and says so. Send another message to continue. Every round is one more request to the service, and counts toward its usage and rate limits.

**New Chat** starts over. The conversation is not saved by redcolumn or in your history with the service.
