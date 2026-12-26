import { msg } from '@nb/i18n';

/**
 * The text the desktop app's main process shows (apps/desktop/src: `t('…')`), in the interface
 * language, keyed by its English. The main process cannot load the catalogs itself, so the page sends
 * this table once it has chosen its language. mainStrings.test.ts checks that every `t('…')` is here.
 */
export function mainProcessStrings(): Record<string, string> {
  return {
    'Open': msg('Open'),
    'Save': msg('Save'),
    'All files': msg('All files'),
    'Pictures': msg('Pictures'),
    'PDF, pictures, drawings and models': msg('PDF, pictures, drawings and models'),
    'PDF, pictures and drawings': msg('PDF, pictures and drawings'),
    'PDF and pictures': msg('PDF and pictures'),
    'Add Files': msg('Add Files'),
    'Add Files from Folder': msg('Add Files from Folder'),
    'Choose output folder': msg('Choose output folder'),
    'DWG and DXF drawings': msg('DWG and DXF drawings'),
    'IFC models': msg('IFC models'),
    'Excel Workbook': msg('Excel Workbook'),
    'Choose the card’s PKCS#11 driver': msg('Choose the card’s PKCS#11 driver'),
    'PKCS#11 driver': msg('PKCS#11 driver'),
    'Open a Project folder': msg('Open a Project folder'),
    'Choose where the Project folder goes': msg('Choose where the Project folder goes'),
    'Open a Live Session folder': msg('Open a Live Session folder'),
    'Choose a shared folder for the Live Session': msg('Choose a shared folder for the Live Session'),
    'Choose where the Excel workbook goes': msg('Choose where the Excel workbook goes'),
    'Choose the client’s register file': msg('Choose the client’s register file'),
    'Save the filled-in register': msg('Save the filled-in register'),
    'Choose the workbook to link': msg('Choose the workbook to link'),
    'Word, Excel and PowerPoint files open in redcolumn once LibreOffice is installed.': msg('Word, Excel and PowerPoint files open in redcolumn once LibreOffice is installed.'),
    'redcolumn uses LibreOffice (free) on this computer to turn them into PDFs. Nothing is uploaded. Install it, then open the file again.': msg(
      'redcolumn uses LibreOffice (free) on this computer to turn them into PDFs. Nothing is uploaded. Install it, then open the file again.',
    ),
    'Get LibreOffice': msg('Get LibreOffice'),
    'OK': msg('OK'),
    'This file could not be converted to PDF': msg('This file could not be converted to PDF'),
    'This is not a Word, Excel, PowerPoint or OpenDocument file that can be converted, or its name cannot be used.': msg('This is not a Word, Excel, PowerPoint or OpenDocument file that can be converted, or its name cannot be used.'),
    'The file was not found. It may have been moved or deleted.': msg('The file was not found. It may have been moved or deleted.'),
    'The file is empty.': msg('The file is empty.'),
    'The file is larger than 100 MB, the most that is converted.': msg('The file is larger than 100 MB, the most that is converted.'),
    'redcolumn could not read or write the file or its folder. Check that you may change that folder.': msg('redcolumn could not read or write the file or its folder. Check that you may change that folder.'),
    'The file is in use by another program. Close it and try again.': msg('The file is in use by another program. Close it and try again.'),
    'There is not enough free disk space to convert this file.': msg('There is not enough free disk space to convert this file.'),
    'LibreOffice took too long and was stopped.': msg('LibreOffice took too long and was stopped.'),
    'LibreOffice could not be started.': msg('LibreOffice could not be started.'),
    'LibreOffice could not turn this file into a PDF. It may be damaged, protected with a password, or in a format it does not support.': msg('LibreOffice could not turn this file into a PDF. It may be damaged, protected with a password, or in a format it does not support.'),
    'Every file name for the PDF beside the original is already taken.': msg('Every file name for the PDF beside the original is already taken.'),
    'The file could not be converted to PDF.': msg('The file could not be converted to PDF.'),
    'People connected: {count}': msg('People connected: {count}', { count: '{count}' }),
    'Nobody else is connected.': msg('Nobody else is connected.'),
    'Stop hosting and quit?': msg('Stop hosting and quit?'),
    'Their changes are kept on their computers and sync when you host again.': msg('Their changes are kept on their computers and sync when you host again.'),
    'Stop hosting and quit': msg('Stop hosting and quit'),
    'Cancel': msg('Cancel'),
    // translators: an item in the Mac print dialog's PDF menu; it is a file name, so no / \ or :
    'Print to redcolumn': msg('Print to redcolumn'),
    'Sign-in did not finish.': msg('Sign-in did not finish.'),
    'Sign-in complete.': msg('Sign-in complete.'),
    'You can close this window and return to redcolumn.': msg('You can close this window and return to redcolumn.'),
    'Combine Files in redcolumn': msg('Combine Files in redcolumn'),
    'Convert Files in redcolumn': msg('Convert Files in redcolumn'),
    'Open in redcolumn': msg('Open in redcolumn'),
  };
}
