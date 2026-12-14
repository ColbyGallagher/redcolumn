# Chat with Glean

If your company uses Glean, you can chat with it in redcolumn about the open drawings. Glean can read them, measure, mark them up and total quantities, with the same tools an AI client gets from the [MCP server](#mcp).

Click the red **Chat** button at the right end of the status bar, or use {{Window > Chat}}. The chat opens on the right side of the window. Click the button again to hide it. Drag the chat's left edge to make it wider or narrower. redcolumn remembers whether it was open and how wide it was.

> **Note:** Sign in from the desktop app. Glean only accepts requests from its own websites, so in a web browser this works only through a proxy.

## Sign in

1. Type your company's **Glean instance**. This is usually your company's email domain without the ending, such as `acme` for `acme.com`. You can also type the full address of your Glean server.
2. Click **Sign in with Glean**. Glean opens in your web browser. Sign in there, then come back to redcolumn.
3. If your Glean admin does not let apps sign in this way, make an API token in Glean instead. It needs the **CHAT** permission, and **AGENTS** to list your agents. Click **Use a token instead**, paste it under **Glean API token**, and click **Sign in with token**.

The desktop app saves the sign-in encrypted in your user account, and the page never sees the token. A token pasted into the web version is kept only until you close the tab. The **Sign Out** button at the top of the chat forgets it.

## Pick a model

Glean does not let apps choose the language model. Your Glean admin chooses it. You can choose how Glean works in the **Model** menu:

- **Auto** lets Glean choose between fast and thorough for each question.
- **Fast** answers quickly.
- **Thinking** takes longer and gives better answers.
- The older Glean assistants are also listed, while Glean still offers them.
- **Your agents** are the Glean agents you can use from chat.

## Ask

Type a message and press Enter. Shift+Enter starts a new line. While Glean works, the chat shows **Thinking**, or what Glean is doing at that moment, such as "List the markups on page 3". **Stop** ends it.

- **Mention things with @.** Type `@` to choose an open document, a sheet, a picture or file attachment in a document, or an open 3D model. The name shows as a colored chip, and Glean is told exactly which one you mean. Backspace deletes a chip all at once.
- **Glean knows where you are.** Each message tells Glean which document and page you are looking at.
- **Links in answers.** When Glean writes "page 12", "pages 3–5", "sheet A-201" or "markup #7", the words become links. Click one to go there. Page numbers follow the document's own page labels. A markup link also selects the markup.

## Changes show live, and Undo is one click

Changes Glean makes to markups (adding, editing or deleting them) happen right away. You don't need to allow them first. Each new or changed markup glows for a moment on the page. Click the target button at the top of the chat (**Follow Edits**) to choose whether the view moves to each change.

Under every answer that changed something, the chat says what changed. **Undo Changes** takes back only that answer's changes. Markups you added or changed yourself afterwards stay as they are:

- If you changed a markup after Glean did, your change is kept. Glean's other changes to that markup are still undone. The chat says how many markups kept your edits.
- If you deleted a markup Glean had added, there is nothing to undo for it.
- **Redo** puts the answer's changes back. {{Edit > Undo}} can also take back an Undo Changes.

Glean is told about your undo with your next message, so it does not build on changes that are gone.

Some actions can't be undone in the app: saving, closing or exporting files, changing a document's pages, and anything that leaves redcolumn. For these, the chat asks first. **Allow** and **Deny** buttons appear in the chat, not in a pop-up window. **Deny** tells Glean you said no.

## Show me

Glean can point at things on the drawing:

- **Go to** a page, a sheet, a markup or part of a page. The view scrolls and zooms there.
- **Highlight** markups or areas with a glowing outline, sometimes with a short caption. It fades after a few seconds and is not saved in the document.
- **See your screen.** When you ask "what am I looking at?", Glean can take a picture of the drawing as it shows on your screen. It also gets the page, the markups in view and the words in view. redcolumn uploads the picture to Glean with Glean's file upload for chat. If your Glean doesn't accept pictures, Glean is told so and works from the text.

## Live equations

Glean can write calculations as small live cells, like spreadsheet cells. Each cell shows its result, and the result updates when the markups change:

- `=12.5 * 40` works out a number.
- `total = area(subject:"5/8 GWB") * 1.1` gives the cell a name. Later cells can use the name, such as `=total * 0.08`.
- Quantity functions add up the takeoff, as Quantity Link does: **area**, **length**, **perimeter**, **wallArea**, **volume**, **count**, **markups** (how many markups match) and **cost**. Filter what they add up with `subject:`, `label:`, `layer:`, `color:`, `author:`, `status:`, `space:` and `page:"1-3"`. A list in brackets matches any of its values.
- **sum**, **min**, **max**, **round**, **ceil**, **floor**, **abs** and **sqrt** work too, as do `+ - * / ^` and `%`.

Click a cell to edit it. Press Enter to keep your change, or Esc to cancel it. Cells that use it update. You can also type a line that starts with `=` in your own message. A cell that uses itself, a name that doesn't exist, or quantities in different units shows an error, such as `#cycle`. Point at the error to see what is wrong. With each message, Glean gets the current values of the named cells.

## Checkpoints

redcolumn saves [checkpoints](#checkpoints) of your markups as you and Glean work. The **Checkpoints** tab at the top of the chat lists them.

## How it works, and its limits

Glean's chat can't be given tools directly. So redcolumn lists its tools in your first message and asks Glean to request one in a set format. redcolumn checks each request against the tool's description, runs it, and sends the result back as the next message. If redcolumn can't read Glean's request, it asks once more. After two bad requests, or 12 rounds of tools for one message, it stops and says so. Send another message to continue. These limits, and how many pictures go with one message, are in {{File > Preferences…}} under **Interface › Chat**: **Tool Rounds per Message**, **Re-asks after a Bad Reply**, **Tool Calls per Reply**, **Longest Tool Result**, **Pictures per Message**, **Largest Picture** and **Most Agents Listed**.

This depends on Glean following the instructions. A Glean agent set up to ignore them will just answer in text. Every round is one more request to Glean, and Glean limits how often you can chat, so a long task may need a pause.

**New Chat** starts over. The conversation is not saved in your Glean history.
