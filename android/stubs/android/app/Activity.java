package android.app;
public class Activity extends android.view.ContextThemeWrapper {
  protected void onCreate(android.os.Bundle b){}
  protected void onDestroy(){}
  public void onBackPressed(){}
  public android.view.Window getWindow(){throw new RuntimeException();}
  public void setContentView(android.view.View v){}
  public final void runOnUiThread(Runnable r){}
}
