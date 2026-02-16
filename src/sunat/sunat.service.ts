import {
  Injectable,
  HttpException,
  HttpStatus,
  Logger,
  UnauthorizedException,
  GatewayTimeoutException,
  NotFoundException,
  BadGatewayException,
  InternalServerErrorException,
  BadRequestException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { firstValueFrom, TimeoutError } from 'rxjs';
import { catchError, timeout } from 'rxjs/operators';
import * as AdmZip from 'adm-zip';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  SunatAuthResponse,
  SunatTicketResponse,
  SunatStatusResponse,
  SunatArchivoReporte,
  DownloadParams,
} from './sunat.interfaces';

@Injectable()
export class SunatService {
  private readonly logger = new Logger(SunatService.name);

  private readonly UNIT_MAP = {
    'GLL': 'US GALON',
    'NIU': 'UNIDAD',
    'LDR': 'LITRO',
    'KGM': 'KILOGRAMO',
    'TNE': 'TONELADA',
    'MTR': 'METRO',
    'ZZ': 'UNIDAD',
    'BX': 'CAJA',
    'DZN': 'DOCENA',
  };

  private readonly AUTH_BASE_URL = 'https://api-seguridad.sunat.gob.pe/v1/clientessol';
  private readonly SIRE_BASE_URL = 'https://api-sire.sunat.gob.pe/v1/contribuyente/migeigv/libros';

  private readonly POLLING_INTERVAL_MS = 3000;
  private readonly POLLING_MAX_ATTEMPTS = 60;
  private readonly HTTP_TIMEOUT_MS = 30000; // 30 segundos

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    @InjectQueue('scraping') private readonly scrapingQueue: Queue,
  ) { }

  async obtenerReportesPorRango(
    periodoInicio: string,
    periodoFin: string,
    ruc: string,
    usuario: string,
    claveSol: string
  ): Promise<Array<{ periodo: string; contenido: any[] }>> {
    try {
      const periodos = this.generarPeriodos(periodoInicio, periodoFin);
      this.logger.log(`Obteniendo reportes para ${periodos.length} períodos: ${periodos.join(', ')}`);

      const resultados: Array<{ periodo: string; contenido: any[] }> = [];

      for (const periodo of periodos) {
        try {
          const contenidoTexto = await this.obtenerReporteFacturacionConReintento(
            periodo,
            ruc,
            usuario,
            claveSol
          );

          const contenidoParseado = this.parsearContenidoSunat(contenidoTexto);
          resultados.push({ periodo, contenido: contenidoParseado });
          
          // Pequeña pausa entre solicitudes para no saturar SUNAT
          await this.delay(1000);
          
        } catch (error) {
          this.logger.warn(`Error obteniendo reporte para periodo ${periodo}: ${error.message}`);
          resultados.push({ periodo, contenido: [] });
        }
      }

      return resultados;

    } catch (error) {
      this.logger.error(`Error en obtenerReportesPorRango: ${error.message}`, error.stack);
      throw new InternalServerErrorException(
        `Error al obtener reportes por rango: ${error.message}`
      );
    }
  }

  private async obtenerReporteFacturacionConReintento(
    periodo: string,
    ruc: string,
    usuario: string,
    claveSol: string,
    intentos: number = 2
  ): Promise<string> {
    let ultimoError: Error;

    for (let intento = 1; intento <= intentos; intento++) {
      try {
        this.logger.log(`Intento ${intento}/${intentos} para periodo ${periodo}`);
        return await this.obtenerReporteFacturacion(periodo, ruc, usuario, claveSol);
      } catch (error) {
        ultimoError = error;
        this.logger.warn(`Intento ${intento} falló para periodo ${periodo}: ${error.message}`);
        
        if (intento < intentos) {
          // Esperar antes de reintentar (backoff exponencial)
          await this.delay(2000 * intento);
        }
      }
    }

    throw ultimoError;
  }

  private transformInvoice(parsedXml: any, filenameHint?: string): any | null {
    try {
      if (!parsedXml) {
        throw new Error('XML parseado es nulo');
      }

      const invoice = parsedXml?.Invoice || parsedXml;

      const getValue = (val: any) => {
        if (val == null) return null;
        if (typeof val !== 'object') return val;
        if (Array.isArray(val)) return getValue(val[0]);
        return val['_'] || val['#text'] || val;
      };

      const get = (obj: any, paths: string[]) => {
        for (const p of paths) {
          const parts = p.split('.');
          let cur = obj;
          let ok = true;
          for (const part of parts) {
            if (cur == null) { ok = false; break; }
            cur = cur[part];
          }
          if (ok && cur != null) return getValue(cur);
        }
        return null;
      };

      const id = get(invoice, ['cbc:ID']);
      if (!id) {
        this.logger.warn('No se pudo extraer ID de la factura, posible XML inválido');
      }

      const fechaEmision = get(invoice, ['cbc:IssueDate']);
      const horaEmision = get(invoice, ['cbc:IssueTime']);

      const supplierParty = invoice['cac:AccountingSupplierParty']?.['cac:Party'];
      const supplierId = get(supplierParty, ['cac:PartyIdentification.cbc:ID']) ||
        get(supplierParty, ['cac:PartyIdentification.ID']);
      const supplierName = get(supplierParty, ['cac:PartyLegalEntity.cbc:RegistrationName']) ||
        get(supplierParty, ['cac:PartyName.cbc:Name']);

      const customerParty = invoice['cac:AccountingCustomerParty']?.['cac:Party'];
      const customerId = get(customerParty, ['cac:PartyIdentification.cbc:ID']);
      const customerName = get(customerParty, ['cac:PartyLegalEntity.cbc:RegistrationName']) ||
        get(customerParty, ['cac:PartyName.cbc:Name']);

      const totals = invoice['cac:LegalMonetaryTotal'];
      const subtotal = parseFloat(get(totals, ['cbc:LineExtensionAmount']) || 0);
      const igv = parseFloat(get(invoice, ['cac:TaxTotal.cbc:TaxAmount']) || 0);
      const total = parseFloat(get(totals, ['cbc:PayableAmount']) || 0);
      const moneda = get(invoice, ['cbc:DocumentCurrencyCode']);

      let lines = invoice['cac:InvoiceLine'];
      if (!lines) lines = [];
      if (!Array.isArray(lines)) lines = [lines];

      const items = lines.map((ln: any) => {
        try {
          const qty = parseFloat(get(ln, ['cbc:InvoicedQuantity']) || 0);
          const unitCode = ln['cbc:InvoicedQuantity']?.['unitCode'] || 'NIU';
          const unidad = this.UNIT_MAP[unitCode] || unitCode;
          const codigo = get(ln, ['cac:Item.cac:SellersItemIdentification.cbc:ID']) || get(ln, ['cac:Item.cbc:ID']);
          const descripcion = get(ln, ['cac:Item.cbc:Description']);
          const valorUnitario = parseFloat(get(ln, ['cac:Price.cbc:PriceAmount']) || 0);

          return {
            cantidad: isNaN(qty) ? 0 : qty,
            unidad: unidad || 'UNIDAD',
            codigo: codigo || '',
            descripcion: descripcion || '',
            valorUnitario: isNaN(valorUnitario) ? 0 : valorUnitario,
            icbper: 0,
          };
        } catch (itemError) {
          this.logger.warn(`Error procesando item de línea: ${itemError.message}`);
          return null;
        }
      }).filter(item => item !== null);

      return {
        id: id || '',
        fechaEmision: fechaEmision || '',
        horaEmision: horaEmision || '',
        moneda: moneda || 'PEN',
        emisor: {
          ruc: supplierId || '',
          nombre: supplierName || '',
        },
        receptor: {
          ruc: customerId || '',
          nombre: customerName || '',
        },
        subtotal: isNaN(subtotal) ? 0 : subtotal,
        igv: isNaN(igv) ? 0 : igv,
        total: isNaN(total) ? 0 : total,
        items,
        archivoXml: filenameHint || '',
      };
    } catch (err) {
      this.logger.warn(`transformInvoice: error al mapear XML -> JSON: ${err.message}`);
      return null;
    }
  }

  private generarPeriodos(periodoInicio: string, periodoFin: string): string[] {
    try {
      const periodos: string[] = [];

      let anioActual = parseInt(periodoInicio.substring(0, 4), 10);
      let mesActual = parseInt(periodoInicio.substring(4, 6), 10);

      const anioFin = parseInt(periodoFin.substring(0, 4), 10);
      const mesFin = parseInt(periodoFin.substring(4, 6), 10);

      if (isNaN(anioActual) || isNaN(mesActual) || isNaN(anioFin) || isNaN(mesFin)) {
        throw new Error('Formato de período inválido');
      }

      while (anioActual < anioFin || (anioActual === anioFin && mesActual <= mesFin)) {
        const periodo = `${anioActual}${mesActual.toString().padStart(2, '0')}`;
        periodos.push(periodo);

        mesActual++;
        if (mesActual > 12) {
          mesActual = 1;
          anioActual++;
        }
      }

      return periodos;
    } catch (error) {
      this.logger.error(`Error generando períodos: ${error.message}`);
      return [];
    }
  }

  async obtenerReporteFacturacion(
    periodo: string,
    ruc: string,
    usuario: string,
    claveSol: string
  ): Promise<string> {
    try {
      this.logger.log(`Iniciando flujo de obtención de reporte para periodo: ${periodo}`);

      const token = await this.getAccessTokenConCredenciales(ruc, usuario, claveSol);
      this.logger.log('Autenticación exitosa');

      const ticketResponse = await this.requestExportTicket(token, periodo);
      this.logger.log(`Ticket obtenido: ${ticketResponse.numTicket}`);

      const archivoReporte = await this.pollTicketStatus(
        token,
        ticketResponse.numTicket,
        periodo,
      );
      this.logger.log(`Archivo listo: ${archivoReporte.nomArchivoReporte}`);

      const downloadParams: DownloadParams = {
        nomArchivoReporte: archivoReporte.nomArchivoReporte,
        codTipoArchivoReporte: '00',
        perTributario: periodo,
        codProceso: '10',
        numTicket: ticketResponse.numTicket,
      };
      
      const zipBuffer = await this.downloadZipFile(token, downloadParams);
      this.logger.log(`ZIP descargado: ${zipBuffer.length} bytes`);

      const contenido = this.extractTextFromZip(zipBuffer);
      this.logger.log(`Contenido extraído: ${contenido.length} caracteres`);

      return contenido;
    } catch (error) {
      this.logger.error(`Error en flujo de obtención de reporte para período ${periodo}:`, error);
      
      // Mapear errores específicos
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      if (error instanceof GatewayTimeoutException) {
        throw error;
      }
      if (error.message?.includes('No se encontraron registros')) {
        throw new NotFoundException(`No se encontraron registros para el período ${periodo}`);
      }
      
      throw new BadGatewayException(
        `Error al obtener reporte de SUNAT para período ${periodo}: ${error.message}`
      );
    }
  }

  private async getAccessTokenConCredenciales(
    ruc: string,
    usuario: string,
    claveSol: string
  ): Promise<string> {
    const clientId = this.configService.get<string>('SUNAT_CLIENT_ID');
    const clientSecret = this.configService.get<string>('SUNAT_CLIENT_SECRET');

    if (!clientId || !clientSecret) {
      throw new InternalServerErrorException(
        'Configuración de SUNAT incompleta. Faltan CLIENT_ID o CLIENT_SECRET en variables de entorno'
      );
    }

    const url = `${this.AUTH_BASE_URL}/${clientId}/oauth2/token/`;

    const params = new URLSearchParams();
    params.append('grant_type', 'password');
    params.append('scope', 'https://api-sire.sunat.gob.pe');
    params.append('client_id', clientId);
    params.append('client_secret', clientSecret);
    params.append('username', `${ruc}${usuario}`);
    params.append('password', claveSol);

    try {
      const response = await firstValueFrom(
        this.httpService.post<SunatAuthResponse>(url, params.toString(), {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          timeout: this.HTTP_TIMEOUT_MS,
        }).pipe(
          timeout(this.HTTP_TIMEOUT_MS),
          catchError(err => {
            if (err.name === 'TimeoutError') {
              throw new GatewayTimeoutException('Tiempo de espera agotado en autenticación SUNAT');
            }
            throw err;
          })
        )
      );

      if (!response.data.access_token) {
        throw new UnauthorizedException('SUNAT no devolvió token de acceso');
      }

      return response.data.access_token;
    } catch (error) {
      const errorMessage = error.response?.data?.error_description || error.message;
      this.logger.error('Error de autenticación SUNAT', errorMessage);
      
      if (error.response?.status === 400) {
        throw new UnauthorizedException('Credenciales SUNAT inválidas o cuenta bloqueada');
      }
      if (error.response?.status === 401) {
        throw new UnauthorizedException('No autorizado para acceder a SUNAT');
      }
      if (error.response?.status === 429) {
        throw new BadGatewayException('Demasiadas solicitudes a SUNAT, intente más tarde');
      }
      
      throw new UnauthorizedException(`Error de autenticación SUNAT: ${errorMessage}`);
    }
  }

  private async requestExportTicket(
    token: string,
    periodo: string,
  ): Promise<SunatTicketResponse> {
    const url = `${this.SIRE_BASE_URL}/rce/propuesta/web/propuesta/${periodo}/exportacioncomprobantepropuesta`;

    try {
      const response = await firstValueFrom(
        this.httpService.get<SunatTicketResponse>(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          params: {
            codTipoArchivo: '0',
            codOrigenEnvio: '2',
          },
          timeout: this.HTTP_TIMEOUT_MS,
        }).pipe(
          timeout(this.HTTP_TIMEOUT_MS),
          catchError(err => {
            if (err.name === 'TimeoutError') {
              throw new GatewayTimeoutException('Tiempo de espera agotado solicitando ticket a SUNAT');
            }
            throw err;
          })
        )
      );

      if (!response.data || !response.data.numTicket) {
        throw new Error('SUNAT no devolvió numTicket en la respuesta');
      }

      return response.data;
    } catch (error) {
      const errorMessage = error.response?.data?.msg || error.message;
      this.logger.error('Error al solicitar ticket', errorMessage);
      
      if (error.response?.status === 404) {
        throw new NotFoundException(`No se encontraron datos para el período ${periodo}`);
      }
      if (error.response?.status === 401) {
        throw new UnauthorizedException('Token SUNAT expirado o inválido');
      }
      
      throw new BadGatewayException(
        `Error al solicitar exportación a SUNAT: ${errorMessage}`
      );
    }
  }

  private async pollTicketStatus(
    token: string,
    numTicket: string,
    periodo: string,
  ): Promise<SunatArchivoReporte> {
    const url = `${this.SIRE_BASE_URL}/rvierce/gestionprocesosmasivos/web/masivo/consultaestadotickets`;

    for (let attempt = 1; attempt <= this.POLLING_MAX_ATTEMPTS; attempt++) {
      try {
        this.logger.debug(`Polling intento ${attempt}/${this.POLLING_MAX_ATTEMPTS}`);

        const response = await firstValueFrom(
          this.httpService.get<SunatStatusResponse>(url, {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
            },
            params: {
              perIni: periodo,
              perFin: periodo,
              page: '1',
              perPage: '20',
              numTicket: numTicket,
            },
            timeout: this.HTTP_TIMEOUT_MS,
          }).pipe(
            timeout(this.HTTP_TIMEOUT_MS),
            catchError(err => {
              if (err.name === 'TimeoutError') {
                throw new GatewayTimeoutException('Tiempo de espera agotado consultando estado');
              }
              throw err;
            })
          )
        );

        const registros = response.data.registros;

        if (!registros || registros.length === 0) {
          this.logger.debug('No se encontraron registros aún, esperando...');
          await this.delay(this.POLLING_INTERVAL_MS);
          continue;
        }

        const registro = registros[0];
        const archivoReporte = registro.archivoReporte?.[0];

        if (registro.codEstadoProceso === '06' && archivoReporte) {
          this.logger.log(`Proceso terminado exitosamente en intento ${attempt}`);
          return archivoReporte;
        }

        if (registro.codEstadoProceso === '05') {
          throw new Error(`Proceso en SUNAT falló: ${registro.desEstadoProceso || 'Error desconocido'}`);
        }

        if (!archivoReporte) {
          this.logger.debug(`Estado actual: ${registro.codEstadoProceso} (${registro.desEstadoProceso}), esperando...`);
          await this.delay(this.POLLING_INTERVAL_MS);
          continue;
        }

        this.logger.debug(`Estado actual: ${registro.codEstadoProceso}, esperando...`);
        await this.delay(this.POLLING_INTERVAL_MS);
        
      } catch (error) {
        if (error.response?.status === 404) {
          this.logger.debug('Recurso no encontrado (404), esperando...');
          await this.delay(this.POLLING_INTERVAL_MS);
          continue;
        }
        
        this.logger.error(`Error en polling (intento ${attempt}): ${error.message}`);
        
        // Si es el último intento, lanzar el error
        if (attempt === this.POLLING_MAX_ATTEMPTS) {
          throw error;
        }
        
        // Para otros errores, esperar y continuar
        await this.delay(this.POLLING_INTERVAL_MS);
      }
    }

    throw new GatewayTimeoutException(
      `Timeout esperando respuesta de SUNAT después de ${this.POLLING_MAX_ATTEMPTS} intentos.`
    );
  }

  private async downloadZipFile(
    token: string,
    params: DownloadParams,
  ): Promise<Buffer> {
    const url = `${this.SIRE_BASE_URL}/rvierce/gestionprocesosmasivos/web/masivo/archivoreporte`;

    try {
      const response = await firstValueFrom(
        this.httpService.get(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          params: {
            nomArchivoReporte: params.nomArchivoReporte,
            codTipoArchivoReporte: params.codTipoArchivoReporte,
            perTributario: params.perTributario,
            codProceso: params.codProceso,
            numTicket: params.numTicket,
          },
          responseType: 'arraybuffer',
          timeout: 60000, // 60 segundos para descarga
        }).pipe(
          timeout(60000),
          catchError(err => {
            if (err.name === 'TimeoutError') {
              throw new GatewayTimeoutException('Tiempo de espera agotado descargando archivo ZIP');
            }
            throw err;
          })
        )
      );

      if (!response.data || response.data.length === 0) {
        throw new Error('SUNAT devolvió archivo ZIP vacío');
      }

      return Buffer.from(response.data);
    } catch (error) {
      const errorMessage = error.response?.data?.msg || error.message;
      this.logger.error('Error al descargar archivo', errorMessage);
      
      if (error.response?.status === 404) {
        throw new NotFoundException('Archivo de reporte no encontrado en SUNAT');
      }
      
      throw new BadGatewayException(
        `Error al descargar archivo de SUNAT: ${errorMessage}`
      );
    }
  }

  private extractTextFromZip(zipBuffer: Buffer): string {
    try {
      if (!zipBuffer || zipBuffer.length === 0) {
        throw new Error('Buffer ZIP vacío');
      }

      const zip = new AdmZip(zipBuffer);
      const zipEntries = zip.getEntries();

      if (!zipEntries || zipEntries.length === 0) {
        throw new Error('El archivo ZIP está vacío o corrupto');
      }

      const txtEntry = zipEntries.find((entry) =>
        entry.entryName.toLowerCase().endsWith('.txt')
      );

      if (!txtEntry) {
        const fileNames = zipEntries.map(e => e.entryName).join(', ');
        throw new Error(`No se encontró archivo TXT dentro del ZIP. Archivos encontrados: ${fileNames}`);
      }

      this.logger.debug(`Extrayendo archivo: ${txtEntry.entryName}`);

      const content = zip.readAsText(txtEntry, 'utf-8');

      if (!content || content.trim().length === 0) {
        throw new Error('El archivo TXT extraído está vacío');
      }

      return content;
    } catch (error) {
      this.logger.error('Error al descomprimir archivo', error.message);
      throw new InternalServerErrorException(
        `Error al procesar archivo ZIP: ${error.message}`
      );
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async descargarXmlConScript(options: { 
    rucEmisor: string; 
    serie: string; 
    numero: string; 
    ruc: string; 
    usuario_sol: string; 
    clave_sol: string; 
    timeoutMs?: number; 
  }): Promise<any> {
    const { rucEmisor, serie, numero, ruc, usuario_sol, clave_sol, timeoutMs = 180000 } = options;
    
    let tmpDir = null;
    
    try {
      // Validar que el script existe
      const scriptPath = path.resolve(process.cwd(), 'src', 'script', 'descargaXml.js');
      if (!fs.existsSync(scriptPath)) {
        throw new NotFoundException(`Script no encontrado en: ${scriptPath}`);
      }

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sunat-'));
      const downloadDir = path.join(tmpDir, 'downloads');
      fs.mkdirSync(downloadDir, { recursive: true });

      const env = Object.assign({}, process.env, {
        SUNAT_RUC: ruc,
        SUNAT_USER: usuario_sol,
        SUNAT_PASS: clave_sol,
        DOWNLOAD_DIR: downloadDir,
        RUC_EMISOR: rucEmisor,
        SERIE: serie,
        NUMERO: numero,
        NODE_OPTIONS: '--max-old-space-size=512', // Limitar memoria
      });

      this.logger.log(`Ejecutando script Node.js (Playwright) en ${tmpDir}`);

      const resultado = await new Promise<any>((resolve, reject) => {
        const proc = spawn('node', [scriptPath], { env, cwd: process.cwd() });
        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const timeout = setTimeout(() => {
          timedOut = true;
          proc.kill('SIGKILL');
          reject(new GatewayTimeoutException(`Timeout (${timeoutMs}ms) ejecutando script de descarga`));
        }, timeoutMs);

        proc.stdout.on('data', (data) => { 
          const output = data.toString();
          stdout += output; 
          this.logger.debug(`[stdout]: ${output.trim()}`); 
        });
        
        proc.stderr.on('data', (data) => { 
          const error = data.toString();
          stderr += error; 
          this.logger.error(`[stderr]: ${error.trim()}`); 
        });

        proc.on('close', async (code) => {
          clearTimeout(timeout);
          
          if (timedOut) return;
          
          this.logger.log(`Script finalizó con código ${code}`);

          if (code !== 0 && code !== null) {
            return reject(new BadGatewayException(
              `Script falló con código ${code}${stderr ? ': ' + stderr : ''}`
            ));
          }

          try {
            // Verificar que el directorio de descargas existe y tiene archivos
            if (!fs.existsSync(downloadDir)) {
              return reject(new BadGatewayException('Directorio de descargas no creado'));
            }

            const files = fs.readdirSync(downloadDir);
            this.logger.log(`Archivos detectados en ${downloadDir}: ${files.join(', ')}`);
            
            if (!files || files.length === 0) {
              return reject(new BadGatewayException(
                `No se descargaron archivos para ${rucEmisor}-${serie}-${numero}`
              ));
            }

            // Procesar archivos
            const result = await this.procesarArchivosDescargados(downloadDir, files, serie, tmpDir);
            resolve(result);

          } catch (e) {
            this.logger.error('Error procesando archivos del script', e.message || e);
            reject(new BadGatewayException(`Error procesando archivos: ${e.message}`));
          }
        });

        proc.on('error', (error) => {
          clearTimeout(timeout);
          reject(new BadGatewayException(`Error al ejecutar script: ${error.message}`));
        });
      });

      return resultado;

    } catch (error) {
      // Limpiar directorio temporal en caso de error
      if (tmpDir && fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (cleanupError) {
          this.logger.warn(`Error limpiando directorio temporal: ${cleanupError.message}`);
        }
      }
      
      throw error;
    }
  }

  private async procesarArchivosDescargados(
    downloadDir: string,
    files: string[],
    serie: string,
    tmpDir: string
  ): Promise<any> {
    try {
      const zipFiles = files.filter(f => f.toLowerCase().endsWith('.zip') && !f.toUpperCase().startsWith('R-'));
      const xmlFiles = files.filter(f =>
        f.toLowerCase().endsWith('.xml') && !f.toUpperCase().startsWith('R-')
      );

      let xmlContent = '';
      let filename = '';

      if (zipFiles.length > 0) {
        for (const zf of zipFiles) {
          try {
            const fullPath = path.join(downloadDir, zf);
            const z = new AdmZip(fullPath);
            const entries = z.getEntries().filter(e =>
              e.entryName.toLowerCase().endsWith('.xml') && !e.entryName.toUpperCase().startsWith('R-')
            );
            if (entries.length > 0) {
              xmlContent = entries[0].getData().toString('utf-8');
              filename = entries[0].entryName;
              break;
            }
          } catch (zipError) {
            this.logger.warn(`Error procesando ZIP ${zf}: ${zipError.message}`);
          }
        }
      }

      if (!xmlContent && xmlFiles.length > 0) {
        const xf = xmlFiles[0];
        const fullPath = path.join(downloadDir, xf);
        xmlContent = fs.readFileSync(fullPath, 'utf-8');
        filename = xf;
      }

      if (!xmlContent) {
        throw new BadGatewayException('No se encontró contenido XML válido en la descarga');
      }

      // Parsear XML
      let parseStringPromise: any = null;
      try {
        const xml2js = require('xml2js');
        parseStringPromise = xml2js.parseStringPromise;
      } catch (err) {
        throw new InternalServerErrorException('Dependencia xml2js faltante');
      }

      const parsed = await parseStringPromise(xmlContent, { 
        explicitArray: false, 
        mergeAttrs: true 
      });
      
      const transformed = this.transformInvoice(parsed, filename);

      const pdfFiles = files.filter(f => f.toLowerCase().endsWith('.pdf'));
      let pdfBase64 = '';
      if (pdfFiles.length > 0) {
        const pdfPath = path.join(downloadDir, pdfFiles[0]);
        pdfBase64 = fs.readFileSync(pdfPath).toString('base64');
      }

      let cdrBase64 = '';
      if (!serie.toUpperCase().startsWith('E')) {
        const cdrFiles = files.filter(f => 
          f.toLowerCase().endsWith('.zip') && f.toUpperCase().startsWith('R-')
        );
        if (cdrFiles.length > 0) {
          this.logger.log(`Encontrado archivo CDR: ${cdrFiles[0]}`);
          const cdrPath = path.join(downloadDir, cdrFiles[0]);
          cdrBase64 = fs.readFileSync(cdrPath).toString('base64');
        } else {
          this.logger.warn('No se encontró archivo CDR');
        }
      }

      const xmlBase64 = Buffer.from(xmlContent).toString('base64');

      return {
        transformed,
        files: {
          xml: xmlBase64,
          pdf: pdfBase64,
          cdr: cdrBase64
        }
      };

    } finally {
      // Limpiar directorio temporal
      if (tmpDir && fs.existsSync(tmpDir)) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (cleanupError) {
          this.logger.warn(`Error limpiando directorio temporal: ${cleanupError.message}`);
        }
      }
    }
  }

  async validarCredencialesConScript(
    ruc: string,
    usuario: string,
    claveSol: string
  ): Promise<{ success: boolean; mensaje: string; error?: string }> {
    
    const scriptPath = path.resolve(process.cwd(), 'src', 'script', 'validarCredenciales.js');
    
    return new Promise((resolve) => {
      try {
        this.logger.log(`Ejecutando script de validación para RUC: ${ruc}`);
        
        if (!fs.existsSync(scriptPath)) {
          this.logger.error(`Script no encontrado en: ${scriptPath}`);
          return resolve({ 
            success: false, 
            mensaje: 'Script de validación no encontrado',
            error: 'SCRIPT_NOT_FOUND'
          });
        }
        
        const proc = spawn('node', [scriptPath, ruc, usuario, claveSol]);
        
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        
        const timeout = setTimeout(() => {
          timedOut = true;
          this.logger.error('Timeout ejecutando script de validación');
          proc.kill('SIGKILL');
          resolve({ 
            success: false, 
            mensaje: 'Tiempo de espera agotado validando credenciales',
            error: 'TIMEOUT'
          });
        }, 45000);
        
        proc.stdout.on('data', (data) => {
          const output = data.toString();
          stdout += output;
          this.logger.debug(`[stdout]: ${output.trim()}`);
        });
        
        proc.stderr.on('data', (data) => {
          const error = data.toString();
          stderr += error;
          this.logger.error(`[stderr]: ${error.trim()}`);
        });
        
        proc.on('close', (code) => {
          clearTimeout(timeout);
          
          if (timedOut) return;
          
          this.logger.log(`Script finalizado con código: ${code}`);
          
          try {
            // Buscar la última línea que parece JSON
            const lines = stdout.trim().split('\n');
            let lastJsonLine = '';
            
            for (let i = lines.length - 1; i >= 0; i--) {
              const line = lines[i].trim();
              if (line.startsWith('{') && line.endsWith('}')) {
                lastJsonLine = line;
                break;
              }
            }
            
            if (!lastJsonLine) {
              throw new Error('No se encontró JSON en la salida del script');
            }
            
            const resultado = JSON.parse(lastJsonLine);
            
            resolve({
              success: resultado.success === true,
              mensaje: resultado.mensaje || (resultado.success ? 'Credenciales válidas' : 'Credenciales inválidas'),
              ...(resultado.error && { error: resultado.error })
            });
            
          } catch (error) {
            this.logger.error(`Error parseando resultado: ${error.message}`);
            this.logger.error(`stdout: ${stdout.substring(0, 500)}...`);
            
            // Si el script falló pero tenemos stderr, dar un mensaje más específico
            if (stderr.includes('ECONNREFUSED') || stderr.includes('ETIMEDOUT')) {
              resolve({ 
                success: false, 
                mensaje: 'No se pudo conectar a SUNAT. Verifique su conexión a internet.',
                error: 'CONNECTION_ERROR'
              });
            } else if (stderr.includes('ERR_INVALID_ARG_TYPE')) {
              resolve({ 
                success: false, 
                mensaje: 'Error en el script de validación',
                error: 'SCRIPT_ERROR'
              });
            } else {
              resolve({ 
                success: false, 
                mensaje: 'Error interno al procesar la validación',
                error: 'INTERNAL_ERROR'
              });
            }
          }
        });
        
        proc.on('error', (error) => {
          clearTimeout(timeout);
          this.logger.error(`Error al ejecutar script: ${error.message}`);
          resolve({ 
            success: false, 
            mensaje: `Error al ejecutar script: ${error.message}`,
            error: 'EXECUTION_ERROR'
          });
        });

      } catch (error) {
        this.logger.error(`Error inesperado en validarCredencialesConScript: ${error.message}`);
        resolve({ 
          success: false, 
          mensaje: 'Error inesperado en la validación',
          error: 'UNEXPECTED_ERROR'
        });
      }
    });
  }

  private parsearContenidoSunat(texto: string): any[] {
    try {
      if (!texto || texto.trim().length === 0) {
        this.logger.warn('Contenido de SUNAT vacío');
        return [];
      }

      const lineas = texto.split('\n');
      if (lineas.length < 2) {
        this.logger.warn('Archivo de SUNAT tiene menos de 2 líneas');
        return [];
      }

      const registrosRaw = lineas.slice(1).filter(linea => linea.trim().length > 0);
      const resultados = [];

      for (const linea of registrosRaw) {
        try {
          if (linea.includes('RUC|Apellidos')) continue;

          const c = linea.split('|');
          
          // Validar que tenga al menos 40 campos (estructura esperada de SUNAT)
          if (c.length < 40) {
            this.logger.debug(`Línea con pocos campos (${c.length}), saltando`);
            continue;
          }

          resultados.push({
            rucEmisor: c[0]?.trim() || '',
            razonSocialEmisor: c[1]?.trim() || '',
            periodo: c[2]?.trim() || '',
            carSunat: c[3]?.trim() || '',
            fechaEmision: c[4]?.trim() || '',
            tipoCP: c[6]?.trim() || '',
            serie: c[7]?.trim() || '',
            numero: c[9]?.trim() || '',
            tipoDocReceptor: c[11]?.trim() || '',
            nroDocReceptor: c[12]?.trim() || '',
            nombreReceptor: c[13]?.trim() || '',
            baseGravada: parseFloat(c[14]) || 0,
            igv: parseFloat(c[15]) || 0,
            montoNoGravado: parseFloat(c[20]) || 0,
            total: parseFloat(c[24]) || 0,
            moneda: c[25]?.trim() || 'PEN',
            tipodecambio: parseFloat(c[26]) || 0,
            estado: c[39]?.trim() || ''
          });
        } catch (lineError) {
          this.logger.debug(`Error parseando línea: ${lineError.message}`);
          continue;
        }
      }

      this.logger.log(`Parseados ${resultados.length} registros de SUNAT`);
      return resultados;
      
    } catch (error) {
      this.logger.error(`Error parseando contenido SUNAT: ${error.message}`);
      return [];
    }
  }

  private async _getLatestXmlContent(): Promise<{ xmlContent: string; jsonContent: any; filename: string }> {
    try {
      const scrapingDir = this.configService.get<string>('SCRAPING_DOWNLOAD_DIR')
        || path.join(process.cwd(), 'downloads');

      this.logger.log(`Buscando ZIPs de scraping en: ${scrapingDir}`);

      if (!fs.existsSync(scrapingDir)) {
        throw new NotFoundException('No existe el directorio de descargas del scraping.');
      }

      const files = fs.readdirSync(scrapingDir)
        .map((f) => ({ name: f, full: path.join(scrapingDir, f) }))
        .filter((f) => fs.statSync(f.full).isFile() && f.name.toLowerCase().endsWith('.zip'));

      if (!files || files.length === 0) {
        throw new NotFoundException('No se encontraron archivos ZIP de scraping en el directorio configurado.');
      }

      files.sort((a, b) => fs.statSync(b.full).mtime.getTime() - fs.statSync(a.full).mtime.getTime());
      const latest = files[0];
      this.logger.log(`Usando ZIP más reciente: ${latest.name}`);

      const zip = new AdmZip(latest.full);
      const entries = zip.getEntries().filter((e) =>
        e.entryName.toLowerCase().endsWith('.xml') && !e.entryName.toUpperCase().startsWith('R-')
      );

      if (!entries || entries.length === 0) {
        throw new NotFoundException('No se encontró archivo XML dentro del ZIP más reciente.');
      }

      const xmlEntry = entries[0];
      const xmlContent = xmlEntry.getData().toString('utf-8');

      let parseStringPromise: any = null;
      try {
        const xml2js = require('xml2js');
        parseStringPromise = xml2js.parseStringPromise;
      } catch (err) {
        this.logger.error('La dependencia "xml2js" no está instalada.');
        throw new InternalServerErrorException('Dependencia faltante: xml2js');
      }

      const parsed = await parseStringPromise(xmlContent, { explicitArray: false, mergeAttrs: true });
      const transformed = this.transformInvoice(parsed, xmlEntry.entryName);

      return {
        xmlContent,
        jsonContent: transformed,
        filename: xmlEntry.entryName,
      };
      
    } catch (error) {
      this.logger.error(`Error en _getLatestXmlContent: ${error.message}`);
      throw error;
    }
  }

async encolarScraping(data: any) {
  try {
    this.logger.log(`Encolando trabajo de scraping para ${data.serie}-${data.numero}`);
    
    // BullMQ no tiene una propiedad 'timeout' directa en JobsOptions
    // El timeout se maneja de otras formas:
    // 1. A nivel de worker (configuración global)
    // 2. Usando removeOnFail para limpiar trabajos que fallen por timeout
    
    const job = await this.scrapingQueue.add('descargar-xml', data, {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 5000,
      },
      removeOnComplete: {
        age: 3600, // 1 hora
        count: 1000,
      },
      removeOnFail: {
        age: 24 * 3600, // 24 horas
      },
      // El timeout se puede pasar dentro de los datos del trabajo
      // para que el worker lo maneje
    });

    // Si necesitas almacenar el timeout para usarlo en el worker,
    // puedes agregarlo a los datos del trabajo
    if (data.timeoutMs) {
      // Actualizar el trabajo con el timeout en los datos
      await job.updateData({
        ...job.data,
        timeoutMs: data.timeoutMs
      });
    }

    return {
      success: true,
      jobId: job.id,
      message: 'Trabajo de scraping encolado correctamente',
    };
    
  } catch (error) {
    this.logger.error(`Error encolando scraping: ${error.message}`);
    throw new InternalServerErrorException(
      `Error al encolar trabajo de scraping: ${error.message}`
    );
  }
}

  async getJobStatus(jobId: string) {
    try {
      const job = await this.scrapingQueue.getJob(jobId);

      if (!job) {
        return null;
      }

      const state = await job.getState();
      const progress = job.progress;
      const result = job.returnvalue;
      const reason = job.failedReason;

      return {
        id: job.id,
        state,
        progress,
        result,
        reason,
        attempts: job.attemptsMade,
        timestamp: job.timestamp,
      };
      
    } catch (error) {
      this.logger.error(`Error obteniendo estado del job ${jobId}: ${error.message}`);
      throw new InternalServerErrorException(
        `Error al consultar estado del trabajo: ${error.message}`
      );
    }
  }

  async vaciarCola() {
    try {
      this.logger.log('Vaciando cola de scraping...');
      await this.scrapingQueue.obliterate({ force: true });
      return {
        success: true,
        message: 'Cola de scraping vaciada correctamente',
      };
    } catch (error) {
      this.logger.error(`Error vaciando cola: ${error.message}`);
      throw new InternalServerErrorException(
        `Error al vaciar cola de scraping: ${error.message}`
      );
    }
  }
}