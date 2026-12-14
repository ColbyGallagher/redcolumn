# Chat with Glean

If your company uses Glean, you can use it as the AI in redcolumn's [chat](#chat). Glean can read the open drawings, measure, mark them up and total quantities, with the same tools as the other services. Asking, live changes and **Undo Changes**, links, live equations and checkpoints work as the [chat page](#chat) describes.

> **Note:** Sign in from the desktop app. Glean only accepts requests from its own websites, so in a web browser this works only through a proxy.

## Sign in

1. Open the chat with the red **Chat** button and choose **Glean** under **Service**.
2. Type your company's **Glean instance**. This is usually your company's email domain without the ending, such as `acme` for `acme.com`. You can also type the full address of your Glean server.
3. Click **Sign in with Glean**. Glean opens in your web browser. Sign in there, then come back to redcolumn.
4. If your Glean admin does not let apps sign in this way, make an API token in Glean instead. It needs the **CHAT** permission, and **AGENTS** to list your agents. Click **Use a token instead**, paste it under **Glean API token**, and click **Sign in with token**.

The desktop app saves the sign-in encrypted in your user account, and the page never sees the token. A token pasted into the web version is kept only until you close the tab. The **Sign Out** button at the top of the chat forgets it.

## Pick a model

Glean does not let apps choose the language model. Your Glean admin chooses it. You can choose how Glean works in the **Model** menu:

- **Auto** lets Glean choose between fast and thorough for each question.
- **Fast** answers quickly.
- **Thinking** takes longer and gives better answers.
- The older Glean assistants are also listed, while Glean still offers them.
- **Your agents** are the Glean agents you can use from chat.

## Pictures

When Glean takes a picture of your screen (screenshot_view), redcolumn uploads it to Glean with Glean's file upload for chat. If your Glean doesn't accept pictures, Glean is told so and works from the text.

## How it works, and its limits

Glean's chat can't be given tools directly. So redcolumn lists its tools in your first message and asks Glean to request one in a set format. redcolumn checks each request against the tool's description, runs it, and sends the result back as the next message. If redcolumn can't read Glean's request, it asks once more. After two bad requests, or 12 rounds of tools for one message, it stops and says so. Send another message to continue. These limits, and how many pictures go with one message, are in {{File > Preferences…}} under **Interface › Chat**: **Tool Rounds per Message**, **Re-asks after a Bad Reply**, **Tool Calls per Reply**, **Longest Tool Result**, **Pictures per Message**, **Largest Picture** and **Most Agents Listed**.

This depends on Glean following the instructions. A Glean agent set up to ignore them will just answer in text. Every round is one more request to Glean, and Glean limits how often you can chat, so a long task may need a pause.

**New Chat** starts over. The conversation is not saved in your Glean history.
