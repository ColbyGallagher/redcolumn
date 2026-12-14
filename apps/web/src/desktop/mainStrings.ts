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
    'Sign-in did not finish.': msg('Sign-in did not finish.'),
    'Sign-in complete.': msg('Sign-in complete.'),
    'You can close this window and return to redcolumn.': msg('You can close this window and return to redcolumn.'),
    'Combine Files in redcolumn': msg('Combine Files in redcolumn'),
    'Convert Files in redcolumn': msg('Convert Files in redcolumn'),
    'Open in redcolumn': msg('Open in redcolumn'),
    // translators: an item in the Mac print dialog's PDF menu; it is a file name, so no / or :
    'Print to redcolumn': msg('Print to redcolumn'),
    'Word, Excel and PowerPoint files open in redcolumn once LibreOffice is installed.': msg('Word, Excel and PowerPoint files open in redcolumn once LibreOffice is installed.'),
    'redcolumn uses LibreOffice (free) on this computer to turn them into PDFs. Nothing is uploaded. Install it, then open the file again.': msg(
      'redcolumn uses LibreOffice (free) on this computer to turn them into PDFs. Nothing is uploaded. Install it, then open the file again.',
    ),
    'Get LibreOffice': msg('Get LibreOffice'),
    'OK': msg('OK'),
    'This file could not be converted to PDF': msg('This file could not be converted to PDF'),
    'Sign with your Digital ID from the Windows certificate store?': msg('Sign with your Digital ID from the Windows certificate store?'),
    'Choose Sign only if you have just asked redcolumn to sign a document.': msg('Choose Sign only if you have just asked redcolumn to sign a document.'),
    // translators: a button that signs the document
    'Sign': msg('Sign'),
    'Cancel': msg('Cancel'),
  };
}
