import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { printTicketXml, type JobSettings } from './printOptions';
import { makeTempDir } from './safe';

/**
 * Prints a PDF directly to a Windows printer as vector graphics using the built-in WinRT PDF
 * renderer (`Windows.Data.Pdf`) and Direct2D's `ID2D1PrintControl` (vector XPS to `winspool`).
 * Zero external binaries, works on both x64 and arm64.
 */
const WIN_PRINT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'

$code = @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class RedcolumnVectorPdfPrint
{
    [StructLayout(LayoutKind.Sequential)]
    struct D2D_SIZE_F { public float width; public float height; }

    [StructLayout(LayoutKind.Sequential)]
    struct D2D_RECT_F { public float left, top, right, bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct D2D1_COLOR_F { public float r, g, b, a; }

    [StructLayout(LayoutKind.Sequential)]
    struct D2D1_FACTORY_OPTIONS { public uint debugLevel; }

    [StructLayout(LayoutKind.Sequential)]
    struct D2D1_PRINT_CONTROL_PROPERTIES
    {
        public int fontSubset;
        public float rasterDPI;
        public int colorSpace;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PDF_RENDER_PARAMS
    {
        public D2D_RECT_F SourceRect;
        public uint DestinationWidth;
        public uint DestinationHeight;
        public D2D1_COLOR_F BackgroundColor;
        [MarshalAs(UnmanagedType.U1)]
        public bool IgnoreHighContrast;
    }

    [DllImport("d3d11.dll", ExactSpelling = true)]
    static extern int D3D11CreateDevice(
        IntPtr pAdapter,
        int DriverType,
        IntPtr Software,
        uint Flags,
        IntPtr pFeatureLevels,
        uint FeatureLevels,
        uint SDKVersion,
        out IntPtr ppDevice,
        out int pFeatureLevel,
        out IntPtr ppImmediateContext);

    [DllImport("d2d1.dll", ExactSpelling = true)]
    static extern int D2D1CreateFactory(
        int factoryType,
        [In] ref Guid riid,
        [In] ref D2D1_FACTORY_OPTIONS pFactoryOptions,
        out IntPtr ppIFactory);

    [DllImport("Windows.Data.Pdf.dll", ExactSpelling = true)]
    static extern int PdfCreateRenderer(IntPtr pDevice, out IntPtr ppRenderer);

    [DllImport("ole32.dll", ExactSpelling = true)]
    static extern int CoCreateInstance(
        [In] ref Guid rclsid,
        IntPtr pUnkOuter,
        uint dwClsContext,
        [In] ref Guid riid,
        out IntPtr ppv);

    [DllImport("ole32.dll", ExactSpelling = true)]
    static extern int CreateStreamOnHGlobal(IntPtr hGlobal, [MarshalAs(UnmanagedType.Bool)] bool fDeleteOnRelease, out IntPtr ppstm);

    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHCreateStreamOnFileEx(string pszFile, uint grfMode, uint dwAttributes, [MarshalAs(UnmanagedType.Bool)] bool fCreate, IntPtr pstmTemplate, out IntPtr ppstm);

    [DllImport("prntvpt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int PTOpenProvider(string pszPrinterName, uint dwVersion, out IntPtr phProvider);

    [DllImport("prntvpt.dll", ExactSpelling = true)]
    static extern int PTCloseProvider(IntPtr hProvider);

    [DllImport("prntvpt.dll", ExactSpelling = true)]
    static extern int PTMergeAndValidatePrintTicket(
        IntPtr hProvider,
        IntPtr pBaseTicket,
        IntPtr pDeltaTicket,
        int scope,
        IntPtr pResultTicket,
        out IntPtr pbstrErrorMessage);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1Factory1_CreateDevice(IntPtr self, IntPtr dxgiDevice, out IntPtr d2dDevice);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1Device_CreateDeviceContext(IntPtr self, uint options, out IntPtr deviceContext);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1Device_CreatePrintControl(IntPtr self, IntPtr wicFactory, IntPtr docPackageTarget, ref D2D1_PRINT_CONTROL_PROPERTIES props, out IntPtr printControl);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1DeviceContext_CreateCommandList(IntPtr self, out IntPtr commandList);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate void FnD2D1DeviceContext_SetTarget(IntPtr self, IntPtr image);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate void FnD2D1RenderTarget_BeginDraw(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1RenderTarget_EndDraw(IntPtr self, out ulong tag1, out ulong tag2);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1CommandList_Close(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1PrintControl_AddPage(IntPtr self, IntPtr commandList, D2D_SIZE_F pageSize, IntPtr pagePrintTicketStream, out ulong tag1, out ulong tag2);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnD2D1PrintControl_Close(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnPdfRendererNative_RenderPageToDeviceContext(IntPtr self, IntPtr pdfPage, IntPtr d2dDeviceContext, ref PDF_RENDER_PARAMS renderParams);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int FnPrintDocPkgFactory_CreateTarget(
        IntPtr self,
        [MarshalAs(UnmanagedType.LPWStr)] string printerName,
        [MarshalAs(UnmanagedType.LPWStr)] string jobName,
        IntPtr jobOutputStream,
        IntPtr jobPrintTicketStream,
        out IntPtr docPackageTarget);

    static T VTable<T>(IntPtr obj, int index) where T : class
    {
        IntPtr vt = Marshal.ReadIntPtr(obj);
        IntPtr fn = Marshal.ReadIntPtr(vt, index * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(fn, typeof(T));
    }

    static bool IsCancelled(int hr)
    {
        uint u = unchecked((uint)hr);
        // ERROR_CANCELLED, E_ABORT, XPS_E_JOB_CANCELLED
        return u == 0x800704C7u || u == 0x80004004u || u == 0x80520201u || u == 0x80520001u;
    }

    static void Check(int hr, string step)
    {
        if (hr < 0) throw new COMException(step + " failed: 0x" + hr.ToString("X8"), hr);
    }

    static IntPtr BytesToIStream(byte[] bytes)
    {
        IntPtr pstm;
        Check(CreateStreamOnHGlobal(IntPtr.Zero, true, out pstm), "CreateStreamOnHGlobal");
        IStream stream = (IStream)Marshal.GetObjectForIUnknown(pstm);
        IntPtr written = Marshal.AllocCoTaskMem(4);
        try
        {
            stream.Write(bytes, bytes.Length, written);
            stream.Seek(0, 0, IntPtr.Zero);
        }
        finally
        {
            Marshal.FreeCoTaskMem(written);
            Marshal.ReleaseComObject(stream);
        }
        return pstm;
    }

    static IntPtr BuildPrintTicket(string printerName, string ticketXml)
    {
        if (string.IsNullOrEmpty(ticketXml)) return IntPtr.Zero;
        IntPtr hProvider = IntPtr.Zero;
        IntPtr delta = IntPtr.Zero;
        IntPtr result = IntPtr.Zero;
        IntPtr errBstr = IntPtr.Zero;
        try
        {
            if (PTOpenProvider(printerName, 1, out hProvider) < 0) return IntPtr.Zero;
            delta = BytesToIStream(Encoding.UTF8.GetBytes(ticketXml));
            Check(CreateStreamOnHGlobal(IntPtr.Zero, true, out result), "CreateStreamOnHGlobal(ticket)");
            int hr = PTMergeAndValidatePrintTicket(hProvider, IntPtr.Zero, delta, 2, result, out errBstr);
            if (hr < 0)
            {
                Marshal.Release(result);
                return IntPtr.Zero;
            }
            IStream s = (IStream)Marshal.GetObjectForIUnknown(result);
            s.Seek(0, 0, IntPtr.Zero);
            Marshal.ReleaseComObject(s);
            return result;
        }
        finally
        {
            if (errBstr != IntPtr.Zero) Marshal.FreeBSTR(errBstr);
            if (delta != IntPtr.Zero) Marshal.Release(delta);
            if (hProvider != IntPtr.Zero) PTCloseProvider(hProvider);
        }
    }

    public static string PrintPages(object[] pages, double[] widthsDip, double[] heightsDip, string printerName, string jobName, string outputFile, string ticketXml)
    {
        IntPtr d3dDevice = IntPtr.Zero, d3dCtx = IntPtr.Zero, dxgiDevice = IntPtr.Zero;
        IntPtr d2dFactory = IntPtr.Zero, d2dDevice = IntPtr.Zero, d2dCtx = IntPtr.Zero;
        IntPtr wicFactory = IntPtr.Zero, pkgFactory = IntPtr.Zero, pkgTarget = IntPtr.Zero;
        IntPtr outStream = IntPtr.Zero, ticketStream = IntPtr.Zero, printControl = IntPtr.Zero;
        IntPtr pdfRenderer = IntPtr.Zero;

        try
        {
            int fl;
            // D3D_DRIVER_TYPE_WARP (5), D3D11_CREATE_DEVICE_BGRA_SUPPORT (0x20), D3D11_SDK_VERSION (7)
            Check(D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out d3dDevice, out fl, out d3dCtx), "D3D11CreateDevice");

            Guid iidDxgiDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
            Check(Marshal.QueryInterface(d3dDevice, ref iidDxgiDevice, out dxgiDevice), "QI IDXGIDevice");

            Guid iidD2dFactory1 = new Guid("bb12d362-daee-4b9a-aa1d-14ba401cfa1f");
            var fopts = new D2D1_FACTORY_OPTIONS { debugLevel = 0 };
            Check(D2D1CreateFactory(0, ref iidD2dFactory1, ref fopts, out d2dFactory), "D2D1CreateFactory");

            Check(VTable<FnD2D1Factory1_CreateDevice>(d2dFactory, 17)(d2dFactory, dxgiDevice, out d2dDevice), "CreateDevice");
            Check(VTable<FnD2D1Device_CreateDeviceContext>(d2dDevice, 4)(d2dDevice, 0, out d2dCtx), "CreateDeviceContext");

            Guid clsidWic = new Guid("317d06e8-5f24-433d-bdf7-79ce68d8abc2");
            Guid iidWic = new Guid("7b816b45-1996-4476-b132-de9e247c8af0");
            Check(CoCreateInstance(ref clsidWic, IntPtr.Zero, 1, ref iidWic, out wicFactory), "CoCreateInstance(WIC)");

            Guid clsidPkg = new Guid("348ef17d-6c81-4982-92b4-ee188a43867a");
            Guid iidPkg = new Guid("d2959bf7-b31b-4a3d-9600-712eb1335ba4");
            Check(CoCreateInstance(ref clsidPkg, IntPtr.Zero, 1, ref iidPkg, out pkgFactory), "CoCreateInstance(PrintDocPkgFactory)");

            if (!string.IsNullOrEmpty(outputFile))
            {
                Check(SHCreateStreamOnFileEx(outputFile, 0x1011, 0x80, true, IntPtr.Zero, out outStream), "SHCreateStreamOnFileEx");
            }

            ticketStream = BuildPrintTicket(printerName, ticketXml);

            int hr = VTable<FnPrintDocPkgFactory_CreateTarget>(pkgFactory, 3)(pkgFactory, printerName, jobName, outStream, ticketStream, out pkgTarget);
            if (IsCancelled(hr)) return "cancelled";
            Check(hr, "CreateDocumentPackageTargetForPrintJob");

            // D2D1_PRINT_FONT_SUBSET_MODE_DEFAULT (0), 300 DPI fallback only for non-vector effects, D2D1_COLOR_SPACE_SRGB (1)
            var pprops = new D2D1_PRINT_CONTROL_PROPERTIES { fontSubset = 0, rasterDPI = 300.0f, colorSpace = 1 };
            Check(VTable<FnD2D1Device_CreatePrintControl>(d2dDevice, 5)(d2dDevice, wicFactory, pkgTarget, ref pprops, out printControl), "CreatePrintControl");

            Check(PdfCreateRenderer(dxgiDevice, out pdfRenderer), "PdfCreateRenderer");

            var fnCreateCmdList = VTable<FnD2D1DeviceContext_CreateCommandList>(d2dCtx, 67);
            var fnSetTarget = VTable<FnD2D1DeviceContext_SetTarget>(d2dCtx, 74);
            var fnBeginDraw = VTable<FnD2D1RenderTarget_BeginDraw>(d2dCtx, 48);
            var fnEndDraw = VTable<FnD2D1RenderTarget_EndDraw>(d2dCtx, 49);
            var fnRenderPdf = VTable<FnPdfRendererNative_RenderPageToDeviceContext>(pdfRenderer, 4);
            var fnAddPage = VTable<FnD2D1PrintControl_AddPage>(printControl, 3);
            var fnClosePrint = VTable<FnD2D1PrintControl_Close>(printControl, 4);

            for (int i = 0; i < pages.Length; i++)
            {
                IntPtr cmdList = IntPtr.Zero;
                IntPtr pageUnk = Marshal.GetIUnknownForObject(pages[i]);
                try
                {
                    Check(fnCreateCmdList(d2dCtx, out cmdList), "CreateCommandList");
                    fnSetTarget(d2dCtx, cmdList);
                    fnBeginDraw(d2dCtx);
                    var rparams = new PDF_RENDER_PARAMS
                    {
                        SourceRect = new D2D_RECT_F { left = 0, top = 0, right = 0, bottom = 0 },
                        DestinationWidth = 0,
                        DestinationHeight = 0,
                        BackgroundColor = new D2D1_COLOR_F { r = 1, g = 1, b = 1, a = 1 },
                        IgnoreHighContrast = true
                    };
                    Check(fnRenderPdf(pdfRenderer, pageUnk, d2dCtx, ref rparams), "RenderPageToDeviceContext");
                    ulong t1, t2;
                    Check(fnEndDraw(d2dCtx, out t1, out t2), "EndDraw");
                    fnSetTarget(d2dCtx, IntPtr.Zero);
                    Check(VTable<FnD2D1CommandList_Close>(cmdList, 5)(cmdList), "CommandList.Close");
                    var size = new D2D_SIZE_F { width = (float)widthsDip[i], height = (float)heightsDip[i] };
                    hr = fnAddPage(printControl, cmdList, size, IntPtr.Zero, out t1, out t2);
                    if (IsCancelled(hr)) return "cancelled";
                    Check(hr, "PrintControl.AddPage");
                }
                finally
                {
                    if (pageUnk != IntPtr.Zero) Marshal.Release(pageUnk);
                    if (cmdList != IntPtr.Zero) Marshal.Release(cmdList);
                }
            }
            hr = fnClosePrint(printControl);
            if (IsCancelled(hr)) return "cancelled";
            Check(hr, "PrintControl.Close");
            return "ok";
        }
        finally
        {
            if (pdfRenderer != IntPtr.Zero) Marshal.Release(pdfRenderer);
            if (printControl != IntPtr.Zero) Marshal.Release(printControl);
            if (pkgTarget != IntPtr.Zero) Marshal.Release(pkgTarget);
            if (ticketStream != IntPtr.Zero) Marshal.Release(ticketStream);
            if (outStream != IntPtr.Zero) Marshal.Release(outStream);
            if (pkgFactory != IntPtr.Zero) Marshal.Release(pkgFactory);
            if (wicFactory != IntPtr.Zero) Marshal.Release(wicFactory);
            if (d2dCtx != IntPtr.Zero) Marshal.Release(d2dCtx);
            if (d2dDevice != IntPtr.Zero) Marshal.Release(d2dDevice);
            if (d2dFactory != IntPtr.Zero) Marshal.Release(d2dFactory);
            if (dxgiDevice != IntPtr.Zero) Marshal.Release(dxgiDevice);
            if (d3dCtx != IntPtr.Zero) Marshal.Release(d3dCtx);
            if (d3dDevice != IntPtr.Zero) Marshal.Release(d3dDevice);
        }
    }
}
'@

Add-Type -TypeDefinition $code -Language CSharp
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${'`'}1'
})[0]

function Await($op, $resultType) {
    $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    $task.Wait()
    return $task.Result
}

[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]

$raw = [Console]::In.ReadToEnd()
$in = ConvertFrom-Json $raw

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($in.file)) ([Windows.Storage.StorageFile])
$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])

$count = [int]$doc.PageCount
if ($count -eq 0) {
    Write-Output "ok"
    exit 0
}

$pages = New-Object object[] $count
$ws = New-Object double[] $count
$hs = New-Object double[] $count
for ($i = 0; $i -lt $count; $i++) {
    $p = $doc.GetPage([uint32]$i)
    $pages[$i] = $p
    $ws[$i] = $p.Size.Width
    $hs[$i] = $p.Size.Height
}

try {
    $status = [RedcolumnVectorPdfPrint]::PrintPages($pages, $ws, $hs, [string]$in.printer, [string]$in.jobName, [string]$in.outputFile, [string]$in.ticketXml)
    Write-Output $status
} finally {
    foreach ($p in $pages) { if ($p) { $p.Dispose() } }
}
`;

interface WindowsVectorPrintRequest {
  file: string;
  printer: string;
  jobName: string;
  outputFile: string;
  ticketXml: string;
}

async function runWindowsVectorPrint(request: WindowsVectorPrintRequest): Promise<void> {
  const dir = makeTempDir('redcolumn-winprint-');
  const scriptPath = path.join(dir, 'print.ps1');
  try {
    await fs.writeFile(scriptPath, WIN_PRINT_SCRIPT, 'utf8');
    const payload = JSON.stringify(request);
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { windowsHide: true });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('The printer did not respond in time.'));
      }, 5 * 60_000);
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(stderr.trim() || stdout.trim() || 'Windows vector printing failed.'));
      });
      child.stdin.end(payload, 'utf8');
    });
    if (out !== 'ok' && out !== 'cancelled') {
      throw new Error(out || 'Windows vector printing failed.');
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Prints `file` as vector graphics to `settings.deviceName` on Windows.
 * `outputFile` is optional (used by tests to print to a file without a Save prompt).
 */
export async function printPdfWindows(file: string, settings: JobSettings, outputFile = ''): Promise<void> {
  await runWindowsVectorPrint({
    file,
    printer: settings.deviceName,
    jobName: 'redcolumn',
    outputFile,
    ticketXml: printTicketXml(settings),
  });
}

/**
 * Prints an existing PDF file as vector graphics to `printer` using the printer's default settings
 * (each page keeps its own PDF dimensions). Used by Windows Explorer's `print` / `printto` verbs.
 */
export async function printPdfFileWindows(file: string, printer: string, outputFile = ''): Promise<void> {
  const resolved = path.resolve(file);
  await runWindowsVectorPrint({
    file: resolved,
    printer,
    jobName: path.basename(resolved) || 'redcolumn',
    outputFile,
    ticketXml: '',
  });
}
