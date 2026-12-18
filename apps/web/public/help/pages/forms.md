# Fill in a form

PDF forms have boxes to type in, tick boxes and lists. Fill them in right on the page.

## Fill in fields

1. With the Select tool, click in a field. Field boxes are tinted blue.
2. Type the value.

   ![Typing in a form field](img/fill-field.png)
3. Press [[Tab]] to go to the next field, or [[Enter]] to finish. [[Esc]] cancels what you typed.

Click a tick box to tick or untick it. Click a list to choose from it.

![A form with fields filled in](img/form-filled.png)

## The Forms panel

Click **Forms** on the panel rail (or {{Tools > Form > Forms Panel}}). Every field is listed in tab order, and you can fill them in from here too.

![The Forms panel](img/forms-panel.png)

| Button | Does |
|---|---|
| **Reset** | Clears every field back to its default. |
| **Export XFDF** | Saves the values in a file most PDF programs can import. |
| **Export CSV** | Saves the values for a spreadsheet. |
| **Import…** | Fills the form from XFDF, CSV or JSON data. |

> **Tip:** Need to sign the form? See [Sign with your signature](#signatures).

## Forms that check and work out values

Many permit and government forms carry small scripts, written for Adobe Acrobat, that check what you type and work out totals. redcolumn runs them:

- **Formats.** Numbers, money, percentages, dates, times, zip codes, phone numbers and social security numbers show the way the form lays them out (for example `1234.5` shows as `$1,234.50`, `5551234567` as `(555) 123-4567`). The field keeps what you typed.
- **Typing.** A field for a number only takes digits, a sign and a decimal point; a zip code or phone number field only digits. A date that does not exist is refused when you finish.
- **Checks.** A value out of the allowed range, or one the form's own check refuses, is not kept, and the form's message says why.
- **Totals.** Calculated fields are worked out again after every change, in the order the form gives. They can't be typed in.

The scripts run in a closed sandbox: they can read and change the form's values and show a message, but cannot reach anything else on your computer or the web. Anything else a script asks for (opening a web page, sending email, printing, hiding fields) is not run. The Forms panel lists those parts under **parts of the form's scripts are not run**, so you know what Acrobat would do differently.

Each script has a time limit of about two seconds and a limit on how much it can build, and runs apart from the page, so a script that never ends or tries to use up memory is stopped and listed in the same place, and the form still opens. Patterns a script uses to check text (regular expressions) are refused when they could take very long on a short text, such as one repeat inside another, choices that match the same text, back-to-back optional parts, or a pattern over 500 characters; ordinary patterns for phone numbers, dates, thousands separators and the like run. A pattern that has many repeats is only run on short text.

[Save](#save) when you are done. The values are saved in the PDF's fields, so any PDF program can read them.
